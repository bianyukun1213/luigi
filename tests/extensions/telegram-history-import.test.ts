import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pipeline } from '../../src/core/pipeline.ts';
import type { AvatarUploader } from '../../src/core/avatar-storage.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import type { SiloIdentity } from '../../src/extension/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  CollectingLogger,
  FakeClock,
  FakeUploader,
  ScriptedTransport,
} from '../support/doubles/test-doubles.ts';
import {
  BASE_URL,
  countingIds,
  testCredentialCipher,
} from '../support/harness/harness.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';
import {
  TELEGRAM_EXTENSION_ID,
  telegramExtension,
} from '../../src/extensions/telegram.ts';
import type { TelegramItem } from '../../src/extensions/telegram.ts';
import {
  TelegramHistoryBundleError,
  parseTelegramHistoryBundle,
  summarizeTelegramHistoryBundle,
  telegramHistoryObservations,
} from '../../src/extensions/telegram-history.ts';
import type { ParsedTelegramHistoryBundle } from '../../src/extensions/telegram-history.ts';
import type { BundleManifest, ContractCorpus } from '../../src/extensions/telegram-history-bundle/types.ts';

/**
 * Issue #56: end-to-end pipeline imports of shared `telegram-history-bundle/v2`
 * fixtures through the real Pipeline, real Telegram extension rules, and
 * ordinary repositories, source pages, targets and delivery.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = join(HERE, '../../contracts/telegram-history-bundle/v2');
const OWN_SITE = 'example.test';
const BOT_TOKEN = '123456:SYNTHETIC-BOT-TOKEN';

interface ExpectedNormalized {
  readonly authorIdentity: string;
  readonly authorNativeId?: string;
  readonly authorProfile?: {
    readonly displayName?: string;
    readonly handle?: string;
    readonly profileUrl?: string;
  };
  readonly channelKey?: string;
  readonly body: string;
  readonly siloPermalink: string;
  readonly publishedAt: number;
  readonly links: ReadonlyArray<{ readonly url: string; readonly role: string }>;
  readonly isPublic: boolean;
}

interface ExpectedObservation {
  readonly source: 'channel-post' | 'thread-message';
  readonly postId: number;
  readonly messageId?: number;
  readonly classification: 'silo-post' | 'in-reply-to' | null;
  readonly siloItemId?: string;
  readonly normalized?: ExpectedNormalized;
}

interface ExpectedFixture {
  readonly fixture: string;
  readonly observations: readonly ExpectedObservation[];
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(join(CONTRACT_DIR, relativePath), 'utf8')) as T;
}

function uploadKey(avatar: { readonly path: string }): string {
  return avatar.path.slice('avatars/'.length);
}

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(CONTRACT_DIR, 'valid', name, 'bundle.zip')));
}

function loadFixture(name: string): { parsed: ParsedTelegramHistoryBundle; manifest: BundleManifest; expected: ExpectedFixture } {
  return {
    parsed: parseTelegramHistoryBundle(fixtureBytes(name)),
    manifest: readJson<BundleManifest>(`valid/${name}/manifest.json`),
    expected: readJson<ExpectedFixture>(`valid/${name}/expected.json`),
  };
}

const getMeFetch: typeof globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith('/getMe')) {
    return Response.json({
      ok: true,
      result: {
        id: 900_000_000,
        is_bot: true,
        first_name: 'Luigi',
        username: 'luigi_test_bot',
      },
    });
  }
  return Response.json(
    { ok: false, error_code: 400, description: `unexpected Bot API call ${url}` },
    { status: 400 },
  );
};

interface TelegramWalkthrough {
  readonly repo: Repository;
  readonly pipeline: Pipeline;
  readonly accountId: string;
  readonly identity: SiloIdentity;
  readonly transport: ScriptedTransport;
  readonly clock: FakeClock;
  readonly uploader: FakeUploader | undefined;
}

async function telegramWalkthrough(
  options: {
    readonly avatarStorage?: AvatarUploader;
    readonly onAvatarWork?: () => void;
    readonly ownSites?: readonly string[];
    readonly repo?: Repository;
    readonly clock?: FakeClock;
  } = {},
): Promise<TelegramWalkthrough> {
  const clock = options.clock ?? new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = options.repo ?? new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES }));
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    baseUrl: BASE_URL,
    ownSites: options.ownSites ?? [OWN_SITE],
    clock,
    logger: new CollectingLogger(),
    mintOpaqueId: countingIds('opaque'),
    fetch: getMeFetch,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
    ...(options.avatarStorage === undefined ? {} : { avatarStorage: options.avatarStorage }),
    ...(options.onAvatarWork === undefined ? {} : { onAvatarWork: options.onAvatarWork }),
  });
  const account = await pipeline.connectAccount({
    extensionId: TELEGRAM_EXTENSION_ID,
    credential: BOT_TOKEN,
  });
  assert.equal(account.identity.accountId, 'telegram:private:900000000');
  return {
    repo,
    pipeline,
    accountId: account.id,
    identity: account.identity,
    transport,
    clock,
    uploader: options.avatarStorage instanceof FakeUploader ? options.avatarStorage : undefined,
  };
}

async function previewFor(
  w: TelegramWalkthrough,
  parsed: ParsedTelegramHistoryBundle,
): Promise<
  Awaited<ReturnType<Pipeline['previewObservedItems']>> & {
    readonly bundle: ReturnType<typeof summarizeTelegramHistoryBundle>;
  }
> {
  const preview = await w.pipeline.previewObservedItems<TelegramItem>(
    w.accountId,
    telegramHistoryObservations(parsed),
  );
  return { ...preview, bundle: summarizeTelegramHistoryBundle(parsed, w.identity) };
}

function importBundle(
  w: TelegramWalkthrough,
  parsed: ParsedTelegramHistoryBundle,
): Promise<Awaited<ReturnType<Pipeline['importObservedItems']>>> {
  return w.pipeline.importObservedItems<TelegramItem>(
    w.accountId,
    telegramHistoryObservations(parsed),
  );
}

async function countState(w: TelegramWalkthrough): Promise<{
  interactions: number;
  siloPosts: number;
  authors: number;
  pages: number;
  targets: number;
  jobs: number;
}> {
  const interactions = await w.repo.listInteractions(w.accountId);
  let pages = 0;
  let targets = 0;
  for (const interaction of interactions) {
    const page = await w.repo.findSourcePageByInteraction(interaction.id);
    if (page === undefined) continue;
    pages += 1;
    targets += (await w.repo.listTargets(page.id)).length;
  }
  return {
    interactions: interactions.length,
    siloPosts: (await w.repo.listSiloPosts(w.accountId)).length,
    authors: (await w.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID })).length,
    pages,
    targets,
    jobs: (await w.repo.listAllAvatarJobs()).length,
  };
}

test('bounded-private-channel imports its missing direct comment end to end with ordinary source page, targets and delivery', async () => {
  const w = await telegramWalkthrough();
  const { parsed, expected } = loadFixture('bounded-private-channel');
  const seeded = await w.repo.getSiloAccount(w.accountId);
  assert.ok(seeded !== undefined);
  await w.repo.updateSiloAccount({
    ...seeded,
    cursor: 'live-cursor',
    lastPolledAt: new Date('2025-12-31T23:00:00.000Z'),
    lossWindows: [
      {
        from: new Date('2025-12-31T22:00:00.000Z'),
        to: new Date('2025-12-31T22:30:00.000Z'),
        reason: 'synthetic live gap',
      },
    ],
  });
  const accountBefore = await w.repo.getSiloAccount(w.accountId);
  assert.ok(accountBefore !== undefined);

  const preview = await previewFor(w, parsed);
  assert.equal(preview.bundle.messages, 2);
  assert.equal(preview.bundle.recognizedPosts, 1);
  assert.equal(preview.bundle.directComments, 1);
  assert.equal(preview.bundle.automaticForwardRoots, 1);
  assert.equal(preview.bundle.nestedReplies, 0);
  assert.equal(preview.outcomes.ignored, 1);
  assert.equal(preview.outcomes.unchanged, 0);
  assert.equal(preview.outcomes.refusedNotPublic + preview.outcomes.refusedBlocklist, 0);
  assert.equal(preview.outcomes.sourcePages, 1);
  assert.equal(preview.outcomes.targets, 2);
  assert.deepEqual(preview.bundle.rangeCoverage, {
    requested: parsed.manifest.range.requested,
    coverage: parsed.manifest.range.coverage,
  });
  assert.deepEqual(preview.bundle.avatarAvailability, {
    available: 0,
    none: 1,
    unavailable: 1,
    files: 0,
  });

  const result = await importBundle(w, parsed);
  assert.equal(result.fetched, 3);
  assert.equal(result.outcomes.siloPosts, 1);
  assert.equal(result.outcomes.new, 1);
  assert.equal(result.outcomes.unchanged, 0);
  assert.equal(result.outcomes.ignored, 1);
  assert.equal(result.outcomes.refusedNotPublic + result.outcomes.refusedBlocklist, 0);
  assert.equal(result.sourcePagesMinted.length, preview.outcomes.sourcePages);
  assert.equal(result.targetsCreated.length, preview.outcomes.targets);
  assert.equal(result.delivery.attempted, 2);
  assert.equal(result.delivery.sent, 2);
  assert.deepEqual(
    w.transport.requests.map((request) => request.target).sort(),
    ['https://example.test/eve/91', 'https://example.test/private-post/501'],
  );

  const interactions = await w.repo.listInteractions(w.accountId);
  assert.equal(interactions.length, 1);
  const interaction = interactions[0];
  assert.ok(interaction !== undefined);
  assert.equal(interaction.siloItemId, 'comment:-1002000000012:91');
  assert.equal(interaction.type, 'in-reply-to');
  assert.equal(interaction.authorIdentity, 'telegram:private:510000011');
  assert.equal(interaction.authorDisplayName, 'Eve Synthetic');
  assert.equal(interaction.authorHandle, undefined);
  assert.equal(interaction.authorProfileUrl, undefined);
  assert.equal(interaction.authorAvatarUrl, undefined);
  assert.equal(interaction.body, 'Private comment by Eve: https://example.test/eve/91');
  assert.equal(interaction.siloPermalink, 'https://t.me/c/2000000012/91');
  assert.equal(interaction.publishedAt.getTime(), 1_797_800_600 * 1_000);
  assert.deepEqual(interaction.links, [
    { url: 'https://t.me/c/2000000011/501', role: 'reply-to' },
    { url: 'https://example.test/private-post/501', role: 'in-body' },
    { url: 'https://example.test/eve/91', role: 'in-body' },
  ]);
  assert.ok(interaction.authorId !== undefined);
  const author = await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000011');
  assert.ok(author !== undefined);
  assert.equal(author.id, interaction.authorId);
  assert.equal(author.displayName, 'Eve Synthetic');
  assert.equal(author.handle, undefined);
  assert.equal(author.profileUrl, undefined);
  assert.equal(author.avatarUrl, undefined);
  assert.equal(author.avatarVersion, 0);
  assert.equal(await w.repo.getAvatarJob(author.id), undefined);

  const siloPosts = await w.repo.listSiloPosts(w.accountId);
  assert.equal(siloPosts.length, 1);
  const siloPost = siloPosts[0];
  assert.ok(siloPost !== undefined);
  assert.equal(siloPost.siloItemId, 'channel-post:-1002000000011:501');
  assert.equal(siloPost.authorIdentity, 'telegram:channel:-1002000000011');
  assert.equal(siloPost.body, 'Private synthetic post with https://example.test/private-post/501.');
  assert.equal(siloPost.siloPermalink, 'https://t.me/c/2000000011/501');
  assert.equal(siloPost.authorDisplayName, undefined);

  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  const targets = await w.repo.listTargets(page.id);
  assert.equal(targets.length, 2);
  assert.deepEqual(targets.map((target) => target.state).sort(), ['sent', 'sent']);
  assert.equal((await w.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID })).length, 1);
  assert.equal(
    await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'channel:-1002000000011'),
    undefined,
    'the selected channel appearing only in its posts and automatic-forward root creates no author',
  );

  assert.deepEqual(await w.repo.getSiloAccount(w.accountId), accountBefore);
  assert.equal(expected.observations.filter((entry) => entry.classification === 'in-reply-to').length, result.outcomes.new);
});

test('complete-public-channel imports every direct comment as the accepted fixture normalizes it', async () => {
  const uploader = new FakeUploader();
  let wakes = 0;
  const w = await telegramWalkthrough({
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
  });
  const { parsed, expected } = loadFixture('complete-public-channel');
  const staleAda = await w.repo.createAuthor({
    extensionId: TELEGRAM_EXTENSION_ID,
    authorNativeId: 'private:510000001',
    authorIdentity: 'telegram:private:510000001',
    displayName: 'Stale Ada',
    handle: '@stale_ada',
    profileUrl: 'https://t.me/stale_ada',
  });

  const preview = await previewFor(w, parsed);
  assert.equal(preview.bundle.messages, 14);
  assert.equal(preview.bundle.threads, 2);
  assert.equal(preview.bundle.recognizedPosts, 2);
  assert.equal(preview.bundle.directComments, 10);
  assert.equal(preview.bundle.automaticForwardRoots, 2);
  assert.equal(preview.bundle.nestedReplies, 2);
  assert.equal(preview.outcomes.ignored, 4);
  assert.equal(preview.outcomes.unchanged, 0);
  assert.equal(preview.outcomes.refusedNotPublic + preview.outcomes.refusedBlocklist, 0);
  assert.ok(preview.outcomes.sourcePages === 10);
  assert.ok(preview.outcomes.targets > 10);
  assert.deepEqual(preview.bundle.avatarAvailability, {
    available: 5,
    none: 2,
    unavailable: 1,
    files: 4,
  });

  const result = await importBundle(w, parsed);
  assert.equal(result.fetched, expected.observations.length);
  assert.equal(result.fetched, 16);
  assert.equal(result.outcomes.siloPosts, 2);
  assert.equal(result.outcomes.new, 10);
  assert.equal(result.outcomes.unchanged, 0);
  assert.equal(result.outcomes.ignored, 4);
  assert.equal(result.outcomes.refusedNotPublic + result.outcomes.refusedBlocklist, 0);
  assert.equal(result.sourcePagesMinted.length, preview.outcomes.sourcePages);
  assert.equal(result.targetsCreated.length, preview.outcomes.targets);
  assert.equal(result.delivery.attempted, preview.outcomes.targets);
  assert.equal(result.delivery.sent, preview.outcomes.targets);
  assert.equal(w.transport.requests.length, preview.outcomes.targets);
  assert.equal(wakes, 7, 'available avatar candidates on seven interactions wake the ordinary avatar loop');
  assert.equal(uploader.uploads.length, 0);
  assert.equal(
    await w.repo.listAllAvatarJobs().then((jobs) => jobs.length),
    5,
    'every available user or chat author has one pending upload job; none/unavailable have none',
  );

  const interactions = await w.repo.listInteractions(w.accountId);
  assert.equal(interactions.length, 10);
  const expectedDirect = new Map(
    expected.observations
      .filter((observation) => observation.classification === 'in-reply-to')
      .map((observation) => [observation.siloItemId ?? '', observation] as const),
  );
  for (const interaction of interactions) {
    const observation = expectedDirect.get(interaction.siloItemId);
    assert.ok(observation?.normalized !== undefined, `unexpected interaction ${interaction.siloItemId}`);
    const normalized = observation.normalized;
    assert.equal(interaction.type, 'in-reply-to');
    assert.equal(interaction.authorIdentity, normalized.authorIdentity);
    assert.equal(interaction.authorDisplayName, normalized.authorProfile?.displayName);
    assert.equal(interaction.authorHandle, normalized.authorProfile?.handle);
    assert.equal(interaction.authorProfileUrl, normalized.authorProfile?.profileUrl);
    assert.equal(interaction.body, normalized.body);
    assert.equal(interaction.siloPermalink, normalized.siloPermalink);
    assert.equal(interaction.publishedAt.getTime(), normalized.publishedAt * 1_000);
    assert.deepEqual(interaction.links, normalized.links);
    assert.equal(interaction.authorAvatarUrl, undefined);
    assert.ok(normalized.authorNativeId !== undefined);
    assert.ok(interaction.authorId !== undefined, `${interaction.siloItemId} has a shared author`);
    const author = await w.repo.getAuthor(interaction.authorId);
    assert.equal(author?.authorNativeId, normalized.authorNativeId);
  }

  const mediaOnly = interactions.find(
    (interaction) => interaction.siloItemId === 'comment:-1002000000002:73',
  );
  assert.ok(mediaOnly !== undefined);
  assert.equal(mediaOnly.body, '');
  assert.equal(mediaOnly.authorIdentity, 'telegram:private:510000003');
  assert.equal(mediaOnly.authorDisplayName, 'Cy Synthetic');

  const channelAuthored = interactions.find(
    (interaction) => interaction.siloItemId === 'comment:-1002000000002:72',
  );
  assert.ok(channelAuthored !== undefined);
  assert.equal(channelAuthored.authorIdentity, 'telegram:channel:-1002000000001');
  assert.equal(channelAuthored.authorDisplayName, 'Synthetic Channel');
  assert.equal(channelAuthored.authorHandle, '@synthetic_channel');
  assert.equal(channelAuthored.authorProfileUrl, 'https://t.me/synthetic_channel');
  assert.ok(channelAuthored.authorId !== undefined);
  const channelAuthor = await w.repo.getAuthor(channelAuthored.authorId);
  assert.equal(channelAuthor?.authorNativeId, 'channel:-1002000000001');
  assert.equal(channelAuthor?.authorIdentity, 'telegram:channel:-1002000000001');
  assert.ok(channelAuthor?.avatarUrl === undefined);
  assert.ok((await w.repo.getAvatarJob(channelAuthored.authorId)) !== undefined);

  const discussionAuthored = interactions.find(
    (interaction) => interaction.siloItemId === 'comment:-1002000000002:74',
  );
  assert.ok(discussionAuthored !== undefined);
  assert.equal(discussionAuthored.authorIdentity, 'telegram:supergroup:-1002000000002');
  assert.equal(discussionAuthored.authorDisplayName, 'Synthetic Discussion');
  assert.equal(discussionAuthored.authorHandle, '@synthetic_discussion');
  assert.ok(discussionAuthored.authorId !== undefined);
  const discussionAuthor = await w.repo.getAuthor(discussionAuthored.authorId);
  assert.equal(discussionAuthor?.authorNativeId, 'supergroup:-1002000000002');
  assert.equal(discussionAuthor?.authorIdentity, 'telegram:supergroup:-1002000000002');

  const basicGroupAuthored = interactions.find(
    (interaction) => interaction.siloItemId === 'comment:-1002000000002:79',
  );
  assert.ok(basicGroupAuthored !== undefined);
  assert.equal(basicGroupAuthored.authorIdentity, 'telegram:group:-2000000003');
  assert.equal(basicGroupAuthored.authorDisplayName, 'Synthetic Basic Group');
  assert.equal(basicGroupAuthored.authorHandle, undefined);
  assert.ok(basicGroupAuthored.authorId !== undefined);
  const basicGroupAuthor = await w.repo.getAuthor(basicGroupAuthored.authorId);
  assert.equal(basicGroupAuthor?.authorNativeId, 'group:-2000000003');
  assert.equal(basicGroupAuthor?.authorIdentity, 'telegram:group:-2000000003');
  assert.equal(await w.repo.getAvatarJob(basicGroupAuthor!.id), undefined);
  assert.equal(
    (await w.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID })).length,
    8,
    'all eight bundle effective senders get shared authors; channel posts and roots add none',
  );

  const botAuthored = interactions.find(
    (interaction) => interaction.siloItemId === 'comment:-1002000000002:77',
  );
  assert.ok(botAuthored?.authorId !== undefined);
  const botAuthor = await w.repo.getAuthor(botAuthored.authorId);
  assert.equal(botAuthor?.authorNativeId, 'private:510000005');
  assert.equal(botAuthor?.displayName, 'Synthetic Notify Bot');

  const updatedAda = await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000001');
  assert.ok(updatedAda !== undefined);
  assert.equal(updatedAda.id, staleAda.id, 'the existing author record is reused');
  assert.equal(updatedAda.displayName, 'Ada Synthetic');
  assert.equal(updatedAda.handle, '@ada_synthetic');
  assert.equal(updatedAda.profileUrl, 'https://t.me/ada_synthetic');

  const siloPosts = await w.repo.listSiloPosts(w.accountId);
  assert.deepEqual(
    siloPosts.map((post) => post.siloItemId).sort(),
    ['channel-post:-1002000000001:401', 'channel-post:-1002000000001:402'],
  );
  assert.equal(siloPosts.find((post) => post.siloItemId.endsWith(':402'))?.body,
    'Second synthetic post with a link https://example.test/post-402 and a short note.');

  const previewAfter = await previewFor(w, parsed);
  assert.equal(previewAfter.outcomes.unchanged, 10);
  assert.equal(previewAfter.outcomes.sourcePages, 0);
  assert.equal(previewAfter.outcomes.targets, 0);
  assert.equal(previewAfter.bundle.directComments, 10);
  assert.equal(previewAfter.outcomes.ignored, 4);
  assert.equal(previewAfter.bundle.recognizedPosts, 2);

  const transportBefore = w.transport.requests.length;
  const jobsBefore = await w.repo.listAllAvatarJobs();
  const stateBefore = await countState(w);
  const second = await importBundle(w, parsed);
  assert.equal(second.fetched, 16);
  assert.equal(second.outcomes.new, 0);
  assert.equal(second.outcomes.unchanged, 10);
  assert.equal(second.outcomes.ignored, 4);
  assert.equal(second.outcomes.siloPosts, 2);
  assert.deepEqual(second.sourcePagesMinted, []);
  assert.deepEqual(second.targetsCreated, []);
  assert.equal(second.delivery.attempted, 0);
  assert.equal(w.transport.requests.length, transportBefore);
  assert.deepEqual(await w.repo.listAllAvatarJobs(), jobsBefore);
  assert.deepEqual(await countState(w), stateBefore);
  void wakes;
});

test('empty-complete-snapshot imports nothing and leaves the repository and account unchanged', async () => {
  const w = await telegramWalkthrough();
  const { parsed } = loadFixture('empty-complete-snapshot');
  const accountBefore = await w.repo.getSiloAccount(w.accountId);
  const preview = await previewFor(w, parsed);
  assert.equal(preview.fetched, 0);
  assert.deepEqual(preview.outcomes, {
    new: 0,
    updated: 0,
    unchanged: 0,
    ignored: 0,
    refusedNotPublic: 0,
    refusedBlocklist: 0,
    siloPosts: 0,
    sourcePages: 0,
    targets: 0,
    requeuedTargets: 0,
  });
  assert.deepEqual(
    { ...preview.bundle, rangeCoverage: undefined, avatarAvailability: undefined },
    {
      messages: 0,
      threads: 0,
      recognizedPosts: 0,
      directComments: 0,
      automaticForwardRoots: 0,
      nestedReplies: 0,
      rangeCoverage: undefined,
      avatarAvailability: undefined,
    },
  );
  assert.deepEqual(preview.bundle.rangeCoverage, {
    requested: parsed.manifest.range.requested,
    coverage: parsed.manifest.range.coverage,
  });
  assert.deepEqual(preview.bundle.avatarAvailability, {
    available: 0,
    none: 0,
    unavailable: 0,
    files: 0,
  });

  const result = await importBundle(w, parsed);
  assert.deepEqual(
    {
      fetched: result.fetched,
      siloPosts: result.outcomes.siloPosts,
      created: result.outcomes.new,
      skippedExisting: result.outcomes.unchanged,
      dropped: result.outcomes.ignored,
      suppressed: result.outcomes.refusedNotPublic + result.outcomes.refusedBlocklist,
      sourcePages: result.sourcePagesMinted.length,
      targets: result.targetsCreated.length,
      attempted: result.delivery.attempted,
    },
    {
      fetched: 0,
      siloPosts: 0,
      created: 0,
      skippedExisting: 0,
      dropped: 0,
      suppressed: 0,
      sourcePages: 0,
      targets: 0,
      attempted: 0,
    },
  );
  assert.deepEqual(await countState(w), {
    interactions: 0,
    siloPosts: 0,
    authors: 0,
    pages: 0,
    targets: 0,
    jobs: 0,
  });
  assert.deepEqual(await w.repo.getSiloAccount(w.accountId), accountBefore);
  assert.equal(w.transport.requests.length, 0);
});

test('invalid or over-budget bundles are rejected before any repository write', async () => {
  const corpus = readJson<ContractCorpus>('corpus.json');
  const w = await telegramWalkthrough();
  const accountBefore = await w.repo.getSiloAccount(w.accountId);
  for (const invalid of corpus.invalid) {
    const bytes = new Uint8Array(readFileSync(join(CONTRACT_DIR, invalid.bundle)));
    let rejected: unknown;
    try {
      parseTelegramHistoryBundle(bytes);
    } catch (error) {
      rejected = error;
    }
    assert.ok(rejected instanceof TelegramHistoryBundleError, `${invalid.name}: domain bundle error`);
    assert.equal(rejected.statusCode, invalid.expectedStatus, `${invalid.name}: status code`);
    assert.ok(
      rejected.issues.some((issue) => issue.code === invalid.violation),
      `${invalid.name}: issue ${invalid.violation}; got ${rejected.issues.map((issue) => issue.code).join(', ')}`,
    );
    assert.match(rejected.message, new RegExp(invalid.violation));
    assert.deepEqual(await countState(w), {
      interactions: 0,
      siloPosts: 0,
      authors: 0,
      pages: 0,
      targets: 0,
      jobs: 0,
    });
    assert.deepEqual(await w.repo.getSiloAccount(w.accountId), accountBefore);
    assert.equal(w.transport.requests.length, 0);
  }
});

test('a repeated import restores the bundle profile, leaves content targets and poll metadata alone and keeps tombstone snapshots frozen', async () => {
  const w = await telegramWalkthrough();
  const { parsed } = loadFixture('bounded-private-channel');
  await importBundle(w, parsed);
  const interaction = await w.repo.findInteractionBySiloItem(w.accountId, 'comment:-1002000000012:91');
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const author = await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000011');
  assert.ok(author !== undefined);

  // Pretend a live observation later stored a different profile for this author.
  await w.repo.applyAuthorProfile(author.id, {
    displayName: 'Live Eve',
    handle: '@live_eve',
    profileUrl: 'https://t.me/live_eve',
  });
  const account = await w.repo.getSiloAccount(w.accountId);
  assert.ok(account !== undefined);
  await w.repo.updateSiloAccount({
    ...account,
    cursor: 'keep-this-cursor',
    lastPolledAt: new Date('2025-12-31T23:45:00.000Z'),
    lossWindows: [
      {
        from: new Date('2025-12-31T23:00:00.000Z'),
        to: new Date('2025-12-31T23:20:00.000Z'),
        reason: 'keep this gap',
      },
    ],
  });
  const accountBefore = await w.repo.getSiloAccount(w.accountId);
  const authorBefore = await w.repo.getAuthor(author.id);
  const interactionBefore = await w.repo.getInteraction(interaction.id);
  const pageBefore = await w.repo.getSourcePage(page.id);
  const targetsBefore = await w.repo.listTargets(page.id);
  const siloPostsBefore = await w.repo.listSiloPosts(w.accountId);
  assert.ok(authorBefore !== undefined && interactionBefore !== undefined && pageBefore !== undefined);
  const transportBefore = w.transport.requests.length;

  const repeated = await importBundle(w, parsed);
  assert.equal(repeated.fetched, 3);
  assert.equal(repeated.outcomes.new, 0);
  assert.equal(repeated.outcomes.updated, 1);
  assert.equal(repeated.outcomes.unchanged, 0);
  assert.equal(repeated.outcomes.ignored, 1);
  assert.equal(repeated.outcomes.siloPosts, 1);
  assert.equal(repeated.outcomes.requeuedTargets, 0);
  assert.equal(repeated.outcomes.targets, 0);
  assert.equal(repeated.delivery.attempted, 0);
  assert.equal(w.transport.requests.length, transportBefore);
  assert.deepEqual(await w.repo.getSiloAccount(w.accountId), accountBefore);
  const restoredAuthor = await w.repo.getAuthor(author.id);
  assert.equal(restoredAuthor?.displayName, 'Eve Synthetic');
  const restoredInteraction = await w.repo.getInteraction(interaction.id);
  assert.equal(restoredInteraction?.authorDisplayName, 'Eve Synthetic');
  assert.equal(restoredAuthor?.handle, '@live_eve');
  assert.equal(restoredInteraction?.authorHandle, '@live_eve');
  assert.equal(restoredInteraction?.body, interactionBefore.body);
  assert.deepEqual(await w.repo.getSourcePage(page.id), pageBefore);
  assert.deepEqual(await w.repo.listTargets(page.id), targetsBefore);
  assert.deepEqual(await w.repo.listSiloPosts(w.accountId), siloPostsBefore);
  assert.equal(interactionBefore.authorDisplayName, 'Live Eve');
  assert.equal(interactionBefore.authorHandle, '@live_eve');

  // Existing tombstone semantics: a tombstoned page stays untouched by history import.
  await w.repo.updateSourcePage({
    ...pageBefore,
    state: 'tombstone',
    tombstoneCause: 'silo-deleted',
  });
  const tombstonedPage = await w.repo.getSourcePage(page.id);
  const tombstonedInteraction = await w.repo.getInteraction(interaction.id);
  const tombstonedTargets = await w.repo.listTargets(page.id);
  const third = await importBundle(w, parsed);
  assert.equal(third.outcomes.unchanged, 1);
  assert.equal(third.outcomes.new, 0);
  assert.equal(third.delivery.attempted, 0);
  assert.equal(w.transport.requests.length, transportBefore);
  assert.deepEqual(await w.repo.getSourcePage(page.id), tombstonedPage);
  assert.deepEqual(await w.repo.getInteraction(interaction.id), tombstonedInteraction);
  assert.deepEqual(await w.repo.listTargets(page.id), tombstonedTargets);
  assert.deepEqual(await w.repo.getSiloAccount(w.accountId), accountBefore);
});

test('profile facts merge additively and unavailable avatars preserve the stored author avatar state', async () => {
  const uploader = new FakeUploader();
  let wakes = 0;
  const w = await telegramWalkthrough({
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
  });
  const { parsed } = loadFixture('bounded-private-channel');
  const existing = await w.repo.createAuthor({
    extensionId: TELEGRAM_EXTENSION_ID,
    authorNativeId: 'private:510000011',
    authorIdentity: 'telegram:private:510000011',
    displayName: 'Stored Eve',
    handle: '@stored_eve',
    profileUrl: 'https://t.me/stored_eve',
    avatarUrl: 'https://avatars.example/avatars/old-eve',
    avatarVersion: 4,
  });
  const pendingJob = await w.repo.replaceAvatarJob({
    authorId: existing.id,
    mode: 'download',
    descriptor: 'existing-avatar-descriptor',
    snapshotVersion: 4,
    nextAttemptAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  const existingInteraction = await w.repo.createInteraction({
    siloAccountId: w.accountId,
    siloItemId: 'existing-live-comment',
    type: 'in-reply-to',
    authorIdentity: 'telegram:private:510000011',
    authorId: existing.id,
    authorDisplayName: 'Stored Eve',
    authorHandle: '@stored_eve',
    authorProfileUrl: 'https://t.me/stored_eve',
    authorAvatarUrl: 'https://avatars.example/avatars/old-eve',
    avatarVersion: 4,
    body: 'Seen live.',
    siloPermalink: 'https://t.me/c/2000000012/1',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [{ url: 'https://example.test/live/1', role: 'in-body' }],
    contentHash: 'existing-live-hash',
  });
  const seededPage = await w.repo.createSourcePageWithTargets(
    { interactionId: existingInteraction.id, opaqueId: 'existing-live-page', state: 'live' },
    ['https://example.test/live/1'],
  );
  const seededTarget = seededPage.targets[0];
  assert.ok(seededTarget !== undefined);
  await w.repo.updateTarget({ ...seededTarget, state: 'sent', attempts: 1, statusCode: 202 });
  const seededTargetBefore = await w.repo.getTarget(seededTarget.id);

  const result = await importBundle(w, parsed);
  assert.equal(result.outcomes.new, 1);
  assert.equal(result.delivery.attempted, 2);
  assert.equal(wakes, 0, 'none/unavailable avatar states queue no avatar work');
  assert.equal(uploader.uploads.length, 0);
  assert.deepEqual(
    w.transport.requests.map((request) => request.target).sort(),
    ['https://example.test/eve/91', 'https://example.test/private-post/501'],
    'imported targets are delivered once; the existing live target is not redelivered',
  );

  const author = await w.repo.getAuthor(existing.id);
  assert.ok(author !== undefined);
  assert.equal(author.displayName, 'Eve Synthetic', 'the supplied title updates the author');
  assert.equal(author.handle, '@stored_eve', 'the absent bundle username keeps the stored handle');
  assert.equal(author.profileUrl, 'https://t.me/stored_eve', 'the absent bundle username keeps the stored profile URL');
  assert.equal(author.avatarUrl, 'https://avatars.example/avatars/old-eve', 'the existing avatar URL is preserved');
  assert.equal(author.avatarVersion, 4);
  const job = await w.repo.getAvatarJob(author.id);
  assert.ok(job !== undefined, 'pending avatar work is preserved for a none/unavailable state');
  assert.equal(job.id, pendingJob.id);
  assert.equal(job.mode, 'download');
  assert.equal(job.descriptor, 'existing-avatar-descriptor');
  assert.equal(job.snapshotVersion, 4);

  const refreshedExisting = await w.repo.getInteraction(existingInteraction.id);
  assert.ok(refreshedExisting !== undefined);
  assert.equal(refreshedExisting.authorDisplayName, 'Eve Synthetic');
  assert.equal(refreshedExisting.authorHandle, '@stored_eve');
  assert.equal(refreshedExisting.authorProfileUrl, 'https://t.me/stored_eve');
  assert.equal(refreshedExisting.authorAvatarUrl, 'https://avatars.example/avatars/old-eve');
  assert.equal(refreshedExisting.avatarVersion, 4);
  assert.equal(refreshedExisting.body, 'Seen live.');
  assert.deepEqual(
    await w.repo.getTarget(seededTarget.id),
    seededTargetBefore,
    'profile fan-out stages no target redelivery',
  );

  const imported = await w.repo.findInteractionBySiloItem(w.accountId, 'comment:-1002000000012:91');
  assert.ok(imported !== undefined);
  assert.equal(imported.authorId, existing.id);
  assert.equal(imported.authorDisplayName, 'Eve Synthetic');
  assert.equal(imported.authorHandle, '@stored_eve');
  assert.equal(imported.authorProfileUrl, 'https://t.me/stored_eve');
  assert.equal(imported.authorAvatarUrl, 'https://avatars.example/avatars/old-eve');
  assert.equal(imported.avatarVersion, 4);
});

test('available avatars enter the ordinary job/version flow, reuse one upload for shared bytes, and preserve none/unavailable avatars', async () => {
  const uploader = new FakeUploader();
  let wakes = 0;
  const w = await telegramWalkthrough({
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
  });
  const { parsed } = loadFixture('complete-public-channel');
  const adaManifestAvatar = parsed.manifest.authors['user:510000001']?.avatar;
  assert.ok(adaManifestAvatar !== undefined && adaManifestAvatar.state === 'available');
  const sharedPngFile = parsed.avatarFiles.get(adaManifestAvatar.path);
  assert.ok(sharedPngFile !== undefined);
  const botManifestAvatar = parsed.manifest.authors['user:510000005']?.avatar;
  assert.ok(botManifestAvatar !== undefined && botManifestAvatar.state === 'available');
  const botWebpFile = parsed.avatarFiles.get(botManifestAvatar.path);
  assert.ok(botWebpFile !== undefined);
  const channelManifestAvatar = parsed.manifest.authors['channel:broadcast:2000000001']?.avatar;
  assert.ok(channelManifestAvatar !== undefined && channelManifestAvatar.state === 'available');
  const channelJpegFile = parsed.avatarFiles.get(channelManifestAvatar.path);
  assert.ok(channelJpegFile !== undefined);
  const superManifestAvatar = parsed.manifest.authors['channel:megagroup:2000000002']?.avatar;
  assert.ok(superManifestAvatar !== undefined && superManifestAvatar.state === 'available');
  const superGifFile = parsed.avatarFiles.get(superManifestAvatar.path);
  assert.ok(superGifFile !== undefined);

  const oldAdaUrl = 'https://avatars.example/avatars/old-ada';
  const oldCyUrl = 'https://avatars.example/avatars/old-cy';
  const oldDanaUrl = 'https://avatars.example/avatars/old-dana';
  const ada = await w.repo.createAuthor({
    extensionId: TELEGRAM_EXTENSION_ID,
    authorNativeId: 'private:510000001',
    authorIdentity: 'telegram:private:510000001',
    displayName: 'Stored Ada',
    handle: '@stored_ada',
    profileUrl: 'https://t.me/stored_ada',
    avatarUrl: oldAdaUrl,
    avatarVersion: 2,
  });
  const oldAdaJob = await w.repo.replaceAvatarJob({
    authorId: ada.id,
    mode: 'download',
    descriptor: 'ada-pending-avatar',
    snapshotVersion: 2,
    nextAttemptAt: w.clock.now(),
  });
  const liveInteraction = await w.repo.createInteraction({
    siloAccountId: w.accountId,
    siloItemId: 'existing-live-ada',
    type: 'in-reply-to',
    authorIdentity: 'telegram:private:510000001',
    authorId: ada.id,
    authorDisplayName: 'Stored Ada',
    authorHandle: '@stored_ada',
    authorProfileUrl: 'https://t.me/stored_ada',
    authorAvatarUrl: oldAdaUrl,
    avatarVersion: 2,
    body: 'Seen live.',
    siloPermalink: 'https://t.me/c/2000000002/1',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [{ url: 'https://example.test/live/1', role: 'in-body' }],
    contentHash: 'existing-live-ada-hash',
  });
  const livePage = await w.repo.createSourcePageWithTargets(
    { interactionId: liveInteraction.id, opaqueId: 'existing-live-ada-page', state: 'live' },
    ['https://example.test/live/1'],
  );
  const liveTarget = livePage.targets[0];
  assert.ok(liveTarget !== undefined);
  await w.repo.updateTarget({ ...liveTarget, state: 'sent', attempts: 1, statusCode: 202 });
  const liveTargetBefore = await w.repo.getTarget(liveTarget.id);
  assert.ok(liveTargetBefore !== undefined);

  const cy = await w.repo.createAuthor({
    extensionId: TELEGRAM_EXTENSION_ID,
    authorNativeId: 'private:510000003',
    authorIdentity: 'telegram:private:510000003',
    displayName: 'Stored Cy',
    handle: '@stored_cy',
    profileUrl: 'https://t.me/stored_cy',
    avatarUrl: oldCyUrl,
    avatarVersion: 3,
  });
  const cyJob = await w.repo.replaceAvatarJob({
    authorId: cy.id,
    mode: 'download',
    descriptor: 'cy-pending-avatar',
    snapshotVersion: 3,
    nextAttemptAt: w.clock.now(),
  });
  const dana = await w.repo.createAuthor({
    extensionId: TELEGRAM_EXTENSION_ID,
    authorNativeId: 'private:510000004',
    authorIdentity: 'telegram:private:510000004',
    displayName: 'Stored Dana',
    handle: '@stored_dana',
    profileUrl: 'https://t.me/stored_dana',
    avatarUrl: oldDanaUrl,
    avatarVersion: 5,
  });
  const accountBefore = await w.repo.getSiloAccount(w.accountId);

  const preview = await previewFor(w, parsed);
  const result = await importBundle(w, parsed);
  assert.equal(result.outcomes.new, 10);
  assert.equal(result.delivery.attempted, preview.outcomes.targets);
  assert.equal(wakes, 7, 'available avatar candidates on seven interactions wake the ordinary avatar loop');
  assert.equal(uploader.uploads.length, 0);
  assert.equal(
    (await w.repo.listAllAvatarJobs()).length,
    6,
    'all five available authors have jobs plus the preserved Cy job; Dana has none',
  );

  const adaAfterImport = await w.repo.getAuthor(ada.id);
  assert.ok(adaAfterImport !== undefined);
  assert.equal(adaAfterImport.displayName, 'Ada Synthetic');
  assert.equal(adaAfterImport.handle, '@ada_synthetic');
  assert.equal(adaAfterImport.profileUrl, 'https://t.me/ada_synthetic');
  assert.equal(adaAfterImport.avatarUrl, oldAdaUrl, 'the previous upload stays until the new one succeeds');
  assert.equal(adaAfterImport.avatarVersion, 3);
  const adaUploadJob = await w.repo.getAvatarJob(ada.id);
  assert.ok(adaUploadJob !== undefined);
  assert.notEqual(adaUploadJob.id, oldAdaJob.id, 'the available candidate replaces older pending work');
  assert.equal(adaUploadJob.mode, 'upload');
  assert.equal(adaUploadJob.snapshotVersion, 3);
  assert.equal(adaUploadJob.mediaType, adaManifestAvatar.mediaType);
  assert.equal(adaUploadJob.contentHash, adaManifestAvatar.sha256);
  assert.deepEqual(adaUploadJob.bytes, sharedPngFile.bytes);

  const cyAfterImport = await w.repo.getAuthor(cy.id);
  assert.ok(cyAfterImport !== undefined);
  assert.equal(cyAfterImport.displayName, 'Cy Synthetic');
  assert.equal(cyAfterImport.handle, '@stored_cy');
  assert.equal(cyAfterImport.profileUrl, 'https://t.me/stored_cy');
  assert.equal(cyAfterImport.avatarUrl, oldCyUrl);
  assert.equal(cyAfterImport.avatarVersion, 3);
  const cyJobAfter = await w.repo.getAvatarJob(cy.id);
  assert.ok(cyJobAfter !== undefined);
  assert.equal(cyJobAfter.id, cyJob.id);
  assert.equal(cyJobAfter.descriptor, 'cy-pending-avatar');
  assert.equal(cyJobAfter.snapshotVersion, 3);

  const danaAfterImport = await w.repo.getAuthor(dana.id);
  assert.ok(danaAfterImport !== undefined);
  assert.equal(danaAfterImport.displayName, 'Dana Synthetic');
  assert.equal(danaAfterImport.handle, '@dana_synthetic');
  assert.equal(danaAfterImport.profileUrl, 'https://t.me/dana_synthetic');
  assert.equal(danaAfterImport.avatarUrl, oldDanaUrl);
  assert.equal(danaAfterImport.avatarVersion, 5);
  assert.equal(await w.repo.getAvatarJob(dana.id), undefined);

  const existingAfterImport = await w.repo.getInteraction(liveInteraction.id);
  assert.ok(existingAfterImport !== undefined);
  assert.equal(existingAfterImport.authorDisplayName, 'Ada Synthetic');
  assert.equal(existingAfterImport.authorHandle, '@ada_synthetic');
  assert.equal(existingAfterImport.authorProfileUrl, 'https://t.me/ada_synthetic');
  assert.equal(existingAfterImport.authorAvatarUrl, oldAdaUrl);
  assert.equal(existingAfterImport.avatarVersion, 3);
  assert.equal(existingAfterImport.contentHash, 'existing-live-ada-hash');
  assert.deepEqual(await w.repo.getTarget(liveTarget.id), liveTargetBefore);
  assert.equal(
    w.transport.requests.some((request) => request.target === 'https://example.test/live/1'),
    false,
    'profile fan-out and avatar intent never redeliver the existing target',
  );

  const ben = await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000002');
  assert.ok(ben !== undefined);
  const benJob = await w.repo.getAvatarJob(ben.id);
  assert.ok(benJob !== undefined);
  assert.equal(benJob.snapshotVersion, 1);
  assert.equal(benJob.contentHash, adaManifestAvatar.sha256, 'Ben shares Ada bytes and content hash');
  const bot = await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000005');
  assert.ok(bot !== undefined);
  const botJob = await w.repo.getAvatarJob(bot.id);
  assert.ok(botJob !== undefined);
  assert.equal(botJob.snapshotVersion, 1);
  assert.equal(botJob.contentHash, botManifestAvatar.sha256);
  const channelAuthor = await w.repo.findAuthorByNativeId(
    TELEGRAM_EXTENSION_ID,
    'channel:-1002000000001',
  );
  const superAuthor = await w.repo.findAuthorByNativeId(
    TELEGRAM_EXTENSION_ID,
    'supergroup:-1002000000002',
  );
  const basicAuthor = await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'group:-2000000003');
  assert.ok(channelAuthor && superAuthor && basicAuthor);
  assert.equal(channelAuthor.authorIdentity, 'telegram:channel:-1002000000001');
  assert.equal(superAuthor.authorIdentity, 'telegram:supergroup:-1002000000002');
  assert.equal(basicAuthor.authorIdentity, 'telegram:group:-2000000003');
  const channelJob = await w.repo.getAvatarJob(channelAuthor.id);
  assert.ok(channelJob !== undefined);
  assert.equal(channelJob.contentHash, channelManifestAvatar.sha256);
  assert.deepEqual(channelJob.bytes, channelJpegFile.bytes);
  const superJob = await w.repo.getAvatarJob(superAuthor.id);
  assert.ok(superJob !== undefined);
  assert.equal(superJob.contentHash, superManifestAvatar.sha256);
  assert.deepEqual(superJob.bytes, superGifFile.bytes);
  assert.equal(await w.repo.getAvatarJob(basicAuthor.id), undefined);

  const cyInteraction = await w.repo.findInteractionBySiloItem(
    w.accountId,
    'comment:-1002000000002:73',
  );
  assert.ok(cyInteraction !== undefined);
  assert.equal(cyInteraction.authorDisplayName, 'Cy Synthetic');
  assert.equal(cyInteraction.authorHandle, '@stored_cy');
  assert.equal(cyInteraction.authorProfileUrl, 'https://t.me/stored_cy');
  assert.equal(cyInteraction.authorAvatarUrl, oldCyUrl, 'a none observation keeps the stored avatar snapshot');
  assert.equal(cyInteraction.avatarVersion, 3);

  const requestsBeforeUpload = w.transport.requests.length;
  const summary = await w.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 5, 'all five available authors receive an uploaded avatar URL');
  assert.equal(summary.failed, 0);
  assert.equal(uploader.uploads.length, 4, 'each distinct avatar byte set is uploaded once');
  assert.deepEqual(
    uploader.uploads.map((upload) => upload.key).sort(),
    [
      uploadKey(botManifestAvatar),
      uploadKey(superManifestAvatar),
      uploadKey(adaManifestAvatar),
      uploadKey(channelManifestAvatar),
    ].sort(),
  );
  const sharedUrl = uploader.publicUrl(uploadKey(adaManifestAvatar));
  const botUrl = uploader.publicUrl(uploadKey(botManifestAvatar));
  const channelUrl = uploader.publicUrl(uploadKey(channelManifestAvatar));
  const superUrl = uploader.publicUrl(uploadKey(superManifestAvatar));
  assert.deepEqual(uploader.uploads.find((upload) => upload.key.endsWith('.png'))?.bytes, sharedPngFile.bytes);

  const adaAfterUpload = await w.repo.getAuthor(ada.id);
  assert.equal(adaAfterUpload?.avatarUrl, sharedUrl);
  assert.equal(adaAfterUpload?.avatarVersion, 3);
  const benAfterUpload = await w.repo.getAuthor(ben.id);
  assert.equal(benAfterUpload?.avatarUrl, sharedUrl, 'Ben reuses the already published content-addressed URL');
  assert.equal(benAfterUpload?.avatarVersion, 1);
  const botAfterUpload = await w.repo.getAuthor(bot.id);
  assert.equal(botAfterUpload?.avatarUrl, botUrl);
  assert.equal(botAfterUpload?.avatarVersion, 1);
  const channelAfterUpload = await w.repo.getAuthor(channelAuthor.id);
  assert.equal(channelAfterUpload?.avatarUrl, channelUrl);
  assert.equal(channelAfterUpload?.avatarVersion, 1);
  const superAfterUpload = await w.repo.getAuthor(superAuthor.id);
  assert.equal(superAfterUpload?.avatarUrl, superUrl);
  assert.equal(superAfterUpload?.avatarVersion, 1);
  const basicAfterUpload = await w.repo.getAuthor(basicAuthor.id);
  assert.equal(basicAfterUpload?.avatarUrl, undefined);
  assert.equal(basicAfterUpload?.avatarVersion, 0);
  const cyAfterUpload = await w.repo.getAuthor(cy.id);
  assert.equal(cyAfterUpload?.avatarUrl, oldCyUrl);
  assert.equal(cyAfterUpload?.avatarVersion, 3);
  const danaAfterUpload = await w.repo.getAuthor(dana.id);
  assert.equal(danaAfterUpload?.avatarUrl, oldDanaUrl);
  assert.equal(danaAfterUpload?.avatarVersion, 5);
  assert.deepEqual(await w.repo.listAllAvatarJobs(), []);
  assert.deepEqual(await w.repo.getSiloAccount(w.accountId), accountBefore);

  const existingAfterUpload = await w.repo.getInteraction(liveInteraction.id);
  assert.ok(existingAfterUpload !== undefined);
  assert.equal(existingAfterUpload.authorAvatarUrl, sharedUrl);
  assert.equal(existingAfterUpload.avatarVersion, 3);
  assert.equal(existingAfterUpload.contentHash, 'existing-live-ada-hash');
  assert.equal(existingAfterUpload.authorDisplayName, 'Ada Synthetic');
  assert.deepEqual(await w.repo.getTarget(liveTarget.id), liveTargetBefore);
  assert.equal(w.transport.requests.length, requestsBeforeUpload, 'avatar upload never redelivers Webmentions');

  for (const itemId of ['comment:-1002000000002:71', 'comment:-1002000000002:81']) {
    const interaction = await w.repo.findInteractionBySiloItem(w.accountId, itemId);
    assert.ok(interaction !== undefined);
    assert.equal(interaction.authorAvatarUrl, sharedUrl, `${itemId} receives the uploaded Ada URL`);
    assert.equal(interaction.avatarVersion, 3);
  }
  for (const itemId of ['comment:-1002000000002:78', 'comment:-1002000000002:83']) {
    const interaction = await w.repo.findInteractionBySiloItem(w.accountId, itemId);
    assert.ok(interaction !== undefined);
    assert.equal(interaction.authorAvatarUrl, sharedUrl, `${itemId} receives the uploaded Ben URL`);
    assert.equal(interaction.avatarVersion, 1);
  }
  const botInteraction = await w.repo.findInteractionBySiloItem(w.accountId, 'comment:-1002000000002:77');
  assert.ok(botInteraction !== undefined);
  assert.equal(botInteraction.authorAvatarUrl, botUrl);
  assert.equal(botInteraction.avatarVersion, 1);
  const channelInteraction = await w.repo.findInteractionBySiloItem(w.accountId, 'comment:-1002000000002:72');
  assert.ok(channelInteraction !== undefined);
  assert.equal(channelInteraction.authorAvatarUrl, channelUrl);
  assert.equal(channelInteraction.avatarVersion, 1);
  const superInteraction = await w.repo.findInteractionBySiloItem(w.accountId, 'comment:-1002000000002:74');
  assert.ok(superInteraction !== undefined);
  assert.equal(superInteraction.authorAvatarUrl, superUrl);
  assert.equal(superInteraction.avatarVersion, 1);
  const cyInteractionAfterUpload = await w.repo.getInteraction(cyInteraction.id);
  assert.equal(cyInteractionAfterUpload?.authorAvatarUrl, oldCyUrl);
  assert.equal(cyInteractionAfterUpload?.avatarVersion, 3);
  const danaInteraction = await w.repo.findInteractionBySiloItem(w.accountId, 'comment:-1002000000002:76');
  assert.ok(danaInteraction !== undefined);
  assert.equal(danaInteraction.authorAvatarUrl, oldDanaUrl);
  assert.equal(danaInteraction.avatarVersion, 5);

  // Import stays create-only: every direct comment exists now, so another
  // import performs no profile, avatar, job or delivery work.
  const authorsBeforeRepeat = await w.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID });
  const interactionsBeforeRepeat = await w.repo.listInteractions(w.accountId);
  const requestsBeforeRepeat = w.transport.requests.length;
  const wakesBeforeRepeat = wakes;
  const repeat = await importBundle(w, parsed);
  assert.equal(repeat.outcomes.new, 0);
  assert.equal(repeat.outcomes.unchanged, 10);
  assert.equal(repeat.outcomes.ignored, 4);
  assert.equal(repeat.delivery.attempted, 0);
  assert.equal(wakes, wakesBeforeRepeat);
  assert.equal(w.transport.requests.length, requestsBeforeRepeat);
  assert.deepEqual(await w.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID }), authorsBeforeRepeat);
  assert.deepEqual(await w.repo.listInteractions(w.accountId), interactionsBeforeRepeat);
  assert.deepEqual(await w.repo.listAllAvatarJobs(), []);
  assert.deepEqual(await w.repo.getSiloAccount(w.accountId), accountBefore);
});

test('with avatar storage unconfigured, imported available avatar bytes leave ordinary text-only behavior', async () => {
  const w = await telegramWalkthrough();
  const { parsed } = loadFixture('complete-public-channel');
  const preview = await previewFor(w, parsed);
  const result = await importBundle(w, parsed);
  assert.equal(result.outcomes.new, 10);
  assert.equal(result.delivery.attempted, preview.outcomes.targets);
  assert.equal(w.transport.requests.length, preview.outcomes.targets);
  assert.deepEqual(await w.repo.listAllAvatarJobs(), []);
  const authors = await w.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID });
  assert.equal(authors.length, 8, 'users, channel, supergroup and basic group all become authors');
  for (const author of authors) {
    assert.equal(author.avatarUrl, undefined, `${author.authorNativeId} has no uploaded avatar`);
    assert.equal(author.avatarVersion, 0, `${author.authorNativeId} has no avatar intent version`);
  }
  const ada = await w.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000001');
  assert.ok(ada !== undefined);
  assert.equal(ada.displayName, 'Ada Synthetic');
  assert.equal(ada.handle, '@ada_synthetic');
  for (const interaction of await w.repo.listInteractions(w.accountId)) {
    assert.equal(interaction.authorAvatarUrl, undefined);
    assert.equal(interaction.avatarVersion, 0);
  }
});

test('imported avatar jobs and none/unavailable preservation persist across a SQLite restart', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-telegram-history-avatars-'));
  const dataDirectory = join(parent, 'data');
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(parent);
  });
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const openRepository = (newId: string): SqliteRepository => {
    const repo = new SqliteRepository({ dataDirectory, clock, newId: countingIds(newId) });
    opened.push(repo);
    return repo;
  };

  const firstRepo = openRepository('rec');
  const uploader = new FakeUploader();
  let firstWakes = 0;
  const first = await telegramWalkthrough({
    repo: firstRepo,
    clock,
    avatarStorage: uploader,
    onAvatarWork: () => {
      firstWakes += 1;
    },
  });
  const { parsed } = loadFixture('complete-public-channel');
  const sharedPngAvatar = parsed.manifest.authors['user:510000001']?.avatar;
  assert.ok(sharedPngAvatar !== undefined && sharedPngAvatar.state === 'available');
  const sharedPngFile = parsed.avatarFiles.get(sharedPngAvatar.path);
  assert.ok(sharedPngFile !== undefined);
  const botWebpAvatar = parsed.manifest.authors['user:510000005']?.avatar;
  assert.ok(botWebpAvatar !== undefined && botWebpAvatar.state === 'available');
  const channelJpegAvatar = parsed.manifest.authors['channel:broadcast:2000000001']?.avatar;
  assert.ok(channelJpegAvatar !== undefined && channelJpegAvatar.state === 'available');
  const channelJpegFile = parsed.avatarFiles.get(channelJpegAvatar.path);
  assert.ok(channelJpegFile !== undefined);
  const superGifAvatar = parsed.manifest.authors['channel:megagroup:2000000002']?.avatar;
  assert.ok(superGifAvatar !== undefined && superGifAvatar.state === 'available');
  const superGifFile = parsed.avatarFiles.get(superGifAvatar.path);
  assert.ok(superGifFile !== undefined);
  const oldCyUrl = 'https://avatars.example/avatars/persisted-old-cy';
  const oldDanaUrl = 'https://avatars.example/avatars/persisted-old-dana';
  await first.repo.createAuthor({
    extensionId: TELEGRAM_EXTENSION_ID,
    authorNativeId: 'private:510000003',
    authorIdentity: 'telegram:private:510000003',
    displayName: 'Stored Cy',
    handle: '@stored_cy',
    profileUrl: 'https://t.me/stored_cy',
    avatarUrl: oldCyUrl,
    avatarVersion: 3,
  });
  await first.repo.createAuthor({
    extensionId: TELEGRAM_EXTENSION_ID,
    authorNativeId: 'private:510000004',
    authorIdentity: 'telegram:private:510000004',
    displayName: 'Stored Dana',
    avatarUrl: oldDanaUrl,
    avatarVersion: 5,
  });

  const imported = await importBundle(first, parsed);
  assert.equal(imported.outcomes.new, 10);
  assert.equal(firstWakes, 7);
  const jobsAfterImport = await first.repo.listAllAvatarJobs();
  assert.equal(jobsAfterImport.length, 5, 'all five available authors queued uploads; none/unavailable queued nothing');
  const expectedJobAvatars = new Map<
    string,
    { readonly bytes: Uint8Array; readonly mediaType: string }
  >([
    [sharedPngAvatar.sha256, { bytes: sharedPngFile.bytes, mediaType: sharedPngAvatar.mediaType }],
    [botWebpAvatar.sha256, { bytes: parsed.avatarFiles.get(botWebpAvatar.path)!.bytes, mediaType: botWebpAvatar.mediaType }],
    [channelJpegAvatar.sha256, { bytes: channelJpegFile.bytes, mediaType: channelJpegAvatar.mediaType }],
    [superGifAvatar.sha256, { bytes: superGifFile.bytes, mediaType: superGifAvatar.mediaType }],
  ]);
  for (const job of jobsAfterImport) {
    assert.equal(job.mode, 'upload');
    assert.equal(job.snapshotVersion, 1);
    const avatar = expectedJobAvatars.get(job.contentHash ?? '');
    assert.ok(avatar !== undefined, `unexpected job hash ${job.contentHash ?? 'undefined'}`);
    assert.deepEqual(job.bytes, avatar.bytes);
    assert.equal(job.mediaType, avatar.mediaType);
  }
  const authorsBeforeRestart = await first.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID });
  const interactionsBeforeRestart = await first.repo.listInteractions(first.accountId);
  const cyBeforeRestart = authorsBeforeRestart.find((author) => author.authorNativeId === 'private:510000003');
  assert.ok(cyBeforeRestart !== undefined);
  assert.equal(cyBeforeRestart.avatarUrl, oldCyUrl);
  assert.equal(cyBeforeRestart.avatarVersion, 3);
  assert.equal(cyBeforeRestart.displayName, 'Cy Synthetic');
  assert.equal(cyBeforeRestart.handle, '@stored_cy');
  const danaBeforeRestart = authorsBeforeRestart.find((author) => author.authorNativeId === 'private:510000004');
  assert.ok(danaBeforeRestart !== undefined);
  assert.equal(danaBeforeRestart.avatarUrl, oldDanaUrl);
  assert.equal(danaBeforeRestart.avatarVersion, 5);
  await firstRepo.close();

  const secondRepo = openRepository('rec2');
  let secondWakes = 0;
  const second = await telegramWalkthrough({
    repo: secondRepo,
    clock,
    avatarStorage: uploader,
    onAvatarWork: () => {
      secondWakes += 1;
    },
  });
  assert.equal(second.accountId, first.accountId);
  assert.deepEqual(
    await second.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID }),
    authorsBeforeRestart,
    'imported authors and their pending avatar versions survive the restart',
  );
  assert.deepEqual(await second.repo.listInteractions(second.accountId), interactionsBeforeRestart);
  assert.deepEqual(await second.repo.listAllAvatarJobs(), jobsAfterImport);
  assert.equal(secondWakes, 0);

  const summary = await second.pipeline.runAvatarJobs();
  assert.equal(summary.succeeded, 5);
  assert.equal(summary.failed, 0);
  assert.equal(uploader.uploads.length, 4, 'the persisted jobs share one upload per distinct avatar byte set');
  const sharedUrl = uploader.publicUrl(uploadKey(sharedPngAvatar));
  const botUrl = uploader.publicUrl(uploadKey(botWebpAvatar));
  const channelUrl = uploader.publicUrl(uploadKey(channelJpegAvatar));
  const superUrl = uploader.publicUrl(uploadKey(superGifAvatar));
  const adaAfterRestart = await second.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000001');
  assert.equal(adaAfterRestart?.avatarUrl, sharedUrl);
  assert.equal(adaAfterRestart?.avatarVersion, 1);
  const benAfterRestart = await second.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000002');
  assert.equal(benAfterRestart?.avatarUrl, sharedUrl);
  assert.equal(benAfterRestart?.avatarVersion, 1);
  const botAfterRestart = await second.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000005');
  assert.equal(botAfterRestart?.avatarUrl, botUrl);
  assert.equal(botAfterRestart?.avatarVersion, 1);
  const channelAfterRestart = await second.repo.findAuthorByNativeId(
    TELEGRAM_EXTENSION_ID,
    'channel:-1002000000001',
  );
  assert.equal(channelAfterRestart?.avatarUrl, channelUrl);
  assert.equal(channelAfterRestart?.avatarVersion, 1);
  const superAfterRestart = await second.repo.findAuthorByNativeId(
    TELEGRAM_EXTENSION_ID,
    'supergroup:-1002000000002',
  );
  assert.equal(superAfterRestart?.avatarUrl, superUrl);
  assert.equal(superAfterRestart?.avatarVersion, 1);
  const cyAfterRestart = await second.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000003');
  assert.equal(cyAfterRestart?.avatarUrl, oldCyUrl);
  assert.equal(cyAfterRestart?.avatarVersion, 3);
  const danaAfterRestart = await second.repo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000004');
  assert.equal(danaAfterRestart?.avatarUrl, oldDanaUrl);
  assert.equal(danaAfterRestart?.avatarVersion, 5);
  assert.deepEqual(await second.repo.listAllAvatarJobs(), []);
  assert.equal(second.transport.requests.length, 0, 'persisted avatar uploads send no Webmention');
  const adaInteractionAfterRestart = await second.repo.findInteractionBySiloItem(
    second.accountId,
    'comment:-1002000000002:71',
  );
  assert.equal(adaInteractionAfterRestart?.authorAvatarUrl, sharedUrl);
  assert.equal(adaInteractionAfterRestart?.avatarVersion, 1);
  const channelInteractionAfterRestart = await second.repo.findInteractionBySiloItem(
    second.accountId,
    'comment:-1002000000002:72',
  );
  assert.equal(channelInteractionAfterRestart?.authorAvatarUrl, channelUrl);
  assert.equal(channelInteractionAfterRestart?.avatarVersion, 1);
  const superInteractionAfterRestart = await second.repo.findInteractionBySiloItem(
    second.accountId,
    'comment:-1002000000002:74',
  );
  assert.equal(superInteractionAfterRestart?.authorAvatarUrl, superUrl);
  assert.equal(superInteractionAfterRestart?.avatarVersion, 1);
  const cyInteractionAfterRestart = await second.repo.findInteractionBySiloItem(
    second.accountId,
    'comment:-1002000000002:73',
  );
  assert.equal(cyInteractionAfterRestart?.authorAvatarUrl, oldCyUrl);
  assert.equal(cyInteractionAfterRestart?.avatarVersion, 3);
  const danaInteractionAfterRestart = await second.repo.findInteractionBySiloItem(
    second.accountId,
    'comment:-1002000000002:76',
  );
  assert.equal(danaInteractionAfterRestart?.authorAvatarUrl, oldDanaUrl);
  assert.equal(danaInteractionAfterRestart?.avatarVersion, 5);
  await secondRepo.close();

  const thirdRepo = openRepository('rec3');
  const adaAfterReopen = await thirdRepo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000001');
  assert.equal(adaAfterReopen?.avatarUrl, sharedUrl);
  assert.equal(adaAfterReopen?.avatarVersion, 1);
  const botAfterReopen = await thirdRepo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000005');
  assert.equal(botAfterReopen?.avatarUrl, botUrl);
  const cyAfterReopen = await thirdRepo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000003');
  assert.equal(cyAfterReopen?.avatarUrl, oldCyUrl);
  const danaAfterReopen = await thirdRepo.findAuthorByNativeId(TELEGRAM_EXTENSION_ID, 'private:510000004');
  assert.equal(danaAfterReopen?.avatarUrl, oldDanaUrl);
  assert.deepEqual(await thirdRepo.listAllAvatarJobs(), []);
  const persistedInteraction = await thirdRepo.findInteractionBySiloItem(
    first.accountId,
    'comment:-1002000000002:71',
  );
  assert.equal(persistedInteraction?.authorAvatarUrl, sharedUrl);
  assert.equal(persistedInteraction?.avatarVersion, 1);
});
