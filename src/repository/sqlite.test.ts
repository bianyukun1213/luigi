import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { countingIds } from '../fixtures/harness.ts';
import { INTERACTION_KINDS } from '../core/interaction-types.ts';
import type {
  InteractionRecord,
  Repository,
  SiloAccountRecord,
  UserRecord,
} from './interface.ts';
import { DELIVERY_STATES } from './interface.ts';
import { InMemoryRepository } from './memory.ts';
import type { Migration } from './migrations.ts';
import { LATEST_SCHEMA_VERSION, SCHEMA_MIGRATIONS, migrate } from './migrations.ts';
import type { SqliteRepositoryOptions } from './sqlite.ts';
import { DEFAULT_DATABASE_FILE, SqliteRepository } from './sqlite.ts';

/**
 * What the pipeline cannot express about the shipped storage: that a data
 * directory bootstraps itself, that an older database is brought forward, that a
 * newer one is refused, that the log is really a write-ahead log, and that the
 * two implementations refuse the same things for the same reasons.
 *
 * Everything else about this implementation is covered through the pipeline
 * (`src/core/durability.test.ts`), because a test written directly against the
 * repository would be testing SQLite rather than `luigi`.
 */

const OWN = 'https://own.example';

interface Storage {
  readonly dataDirectory: string;
  /**
   * Open the database here. Everything opened is closed before the directory
   * goes, which on Windows is also the check that nothing leaked.
   */
  open(overrides?: Partial<SqliteRepositoryOptions>): SqliteRepository;
}

/** A data directory that does not exist yet, with cleanup ordered after the closes. */
function storage(t: TestContext): Storage {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-sqlite-'));
  const dataDirectory = join(parent, 'data');
  const opened: SqliteRepository[] = [];

  t.after(async () => {
    for (const repo of opened) {
      await repo.close();
    }
    rmSync(parent, { recursive: true, force: true });
  });

  return {
    dataDirectory,
    open(overrides: Partial<SqliteRepositoryOptions> = {}): SqliteRepository {
      const repo = new SqliteRepository({
        dataDirectory,
        newId: countingIds('rec'),
        ...overrides,
      });
      opened.push(repo);
      return repo;
    },
  };
}

test('an empty data directory gets its schema, and is usable straight away', async (t) => {
  // The data directory itself does not exist: an operator points luigi at a
  // path and it appears.
  const { open } = storage(t);
  const repo = open();

  assert.equal(repo.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.ok(existsSync(repo.databaseFile), 'the database file is there');

  const user = await repo.createUser({ meUrl: `${OWN}/` });
  assert.deepEqual(await repo.getUser(user.id), user);

  assert.ok(
    existsSync(`${repo.databaseFile}-wal`),
    'a write-ahead log appears beside it, which is what journal mode the store is in',
  );
});

test('a database at an older schema is migrated, and its rows stay readable', async (t) => {
  const { dataDirectory, open } = storage(t);
  const at = new Date('2026-01-01T00:00:00.000Z');

  // A database as the build before the newest migration left it. Its rows are
  // written by hand rather than by this repository, because this repository
  // writes columns that did not exist then — which is the situation being tested.
  const user: UserRecord = { id: 'rec-1', meUrl: `${OWN}/`, createdAt: at };
  const account: SiloAccountRecord = {
    id: 'rec-2',
    userId: user.id,
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
    cursor: 'c-1',
    // Named although they are absent: the row mapper always produces every
    // optional field, so this is the shape a record comes back in.
    lastPolledAt: undefined,
    nextPollAt: undefined,
    pollIntervalMs: undefined,
    disabledAt: undefined,
    createdAt: at,
  };
  writeVersionOneDatabase(dataDirectory, user, account);

  const upgraded = open();

  assert.equal(upgraded.schemaVersion, LATEST_SCHEMA_VERSION, 'the marker moved forward');
  assert.deepEqual(await upgraded.getUser(user.id), user);
  assert.deepEqual(
    await upgraded.getSiloAccount(account.id),
    account,
    'an account from before there was a scheduler has no schedule, which reads as due',
  );

  const interaction = await upgraded.createInteraction({
    userId: user.id,
    siloAccountId: account.id,
    siloItemId: 'like-1',
    kind: 'like-of',
    authorIdentity: '@bob@fake.example',
    body: 'What a lovely post.',
    siloUrl: 'https://fake.example/@bob/1',
    publishedAt: new Date('2025-12-31T00:00:00.000Z'),
    links: [{ url: `${OWN}/post/1`, role: 'reply-to' }],
    contentHash: 'hash-1',
  });
  const page = await upgraded.createSourcePage({
    userId: user.id,
    interactionId: interaction.id,
    opaqueId: 'opaque-1',
    state: 'live',
  });
  const target = await upgraded.createTarget({
    userId: user.id,
    sourcePageId: page.id,
    targetUrl: `${OWN}/post/1`,
    state: 'unsent',
    attempts: 0,
  });

  assert.deepEqual(await upgraded.getInteraction(interaction.id), interaction);
  assert.deepEqual(await upgraded.getSourcePage(page.id), page);
  assert.deepEqual(await upgraded.getTarget(target.id), target);
  assert.deepEqual(
    await upgraded.findSourcePageByOpaqueId('opaque-1'),
    page,
    'the source page is still served at the same URL',
  );
  assert.deepEqual(await upgraded.listTargets(page.id), [target]);
});

/**
 * Leave a data directory as version 1 left it: the schema from that migration's
 * own statements, and the rows those statements allowed.
 */
function writeVersionOneDatabase(
  dataDirectory: string,
  user: UserRecord,
  account: SiloAccountRecord,
): void {
  mkdirSync(dataDirectory, { recursive: true });
  withRawDatabase(join(dataDirectory, DEFAULT_DATABASE_FILE), (db) => {
    migrate(db, [SCHEMA_MIGRATIONS[0] as Migration]);
    db.prepare('INSERT INTO users (id, me_url, created_at) VALUES (?, ?, ?)').run(
      user.id,
      user.meUrl,
      user.createdAt.getTime(),
    );
    db.prepare('INSERT INTO own_sites (user_id, domain, verified_at) VALUES (?, ?, ?)').run(
      user.id,
      'own.example',
      user.createdAt.getTime(),
    );
    db.prepare(
      `INSERT INTO silo_accounts
         (id, user_id, extension_id, identity_account, identity_json, credential,
          cursor, last_polled_at, disabled_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      account.id,
      account.userId,
      account.extensionId,
      account.identity.accountId,
      JSON.stringify(account.identity),
      account.credential,
      account.cursor ?? null,
      null,
      null,
      account.createdAt.getTime(),
    );
  });
}

test('opening a database that is already current changes nothing', async (t) => {
  const { open } = storage(t);
  const first = open();
  const user = await first.createUser({ meUrl: `${OWN}/` });
  await first.close();

  const second = open();

  assert.equal(second.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.deepEqual(await second.getUser(user.id), user);
});

test('a database from a newer build is refused, and left alone', async (t) => {
  const { dataDirectory, open } = storage(t);
  const repo = open();
  await repo.close();

  const fromTheFuture = LATEST_SCHEMA_VERSION + 1;
  setSchemaVersion(repo.databaseFile, fromTheFuture);

  assert.throws(() => open(), /upgrade luigi/);
  assert.equal(schemaMarker(repo.databaseFile), fromTheFuture, 'and its marker is untouched');

  // The refusal released the file, so the directory can go.
  assert.doesNotThrow(() => rmSync(dataDirectory, { recursive: true, force: true }));
});

test('the schema accepts every interaction kind and delivery state the core declares', async (t) => {
  const { open } = storage(t);
  const repo = open();

  const user = await repo.createUser({ meUrl: `${OWN}/` });
  const account = await repo.createSiloAccount({
    userId: user.id,
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });

  // The schema spells these out, because a migration is history; this is what
  // keeps the two from drifting apart.
  const recorded: InteractionRecord[] = [];
  for (const kind of INTERACTION_KINDS) {
    recorded.push(
      await repo.createInteraction({
        userId: user.id,
        siloAccountId: account.id,
        siloItemId: `item-${kind}`,
        kind,
        authorIdentity: '@bob@fake.example',
        body: `A ${kind}.`,
        publishedAt: new Date('2026-01-01T00:00:00.000Z'),
        links: [],
        contentHash: `hash-${kind}`,
      }),
    );
  }
  assert.equal((await repo.listInteractions(account.id)).length, INTERACTION_KINDS.length);

  const first = recorded[0];
  assert.ok(first !== undefined);
  const page = await repo.createSourcePage({
    userId: user.id,
    interactionId: first.id,
    opaqueId: 'opaque-1',
    state: 'live',
  });
  assert.equal((await repo.getSourcePage(page.id))?.state, 'live');
  for (const state of DELIVERY_STATES) {
    await repo.createTarget({
      userId: user.id,
      sourcePageId: page.id,
      targetUrl: `${OWN}/post/${state}`,
      state,
      attempts: 0,
    });
  }
  assert.deepEqual(
    (await repo.listTargets(page.id)).map((target) => target.state),
    [...DELIVERY_STATES],
  );
});

test('both implementations refuse the same duplicates, for the same stated reason', async (t) => {
  const { open } = storage(t);

  // The in-memory implementation is the stricter of the two on purpose: a test
  // that passes there must not be passing because the fake was more forgiving.
  // These refusals are unreachable through the pipeline, which looks the key up
  // before it writes, so the only way to hold the two together is to ask both.
  const overSqlite = await refusals(open());
  const overMemory = await refusals(new InMemoryRepository({ newId: countingIds('rec') }));

  // The ids are the repository's to mint, and the two mint at different moments
  // — a write that collides may or may not have consumed one — so the words are
  // what has to agree.
  const words = (message: string): string => message.replaceAll(/rec-\d+/g, 'rec-N');
  assert.deepEqual(overSqlite.map(words), overMemory.map(words));
  assert.equal(overSqlite.length, 6, 'every constraint was actually reached');
  for (const [index, constraint] of [
    'own site',
    'silo account',
    'interaction for silo item',
    'source page for interaction',
    'source page at',
    'target',
  ].entries()) {
    assert.match(overSqlite[index] ?? '', new RegExp(`^${constraint} already recorded: `));
  }
});

/**
 * Every way a write can collide with a uniqueness constraint, as the message
 * each implementation raises. The ids come from the same counting factory on
 * both sides, so the messages are directly comparable.
 */
async function refusals(repo: Repository): Promise<string[]> {
  const message = async (run: () => Promise<unknown>): Promise<string> => {
    try {
      await run();
      return 'no error';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const results: string[] = [];
  const now = new Date('2026-01-01T00:00:00.000Z');
  const accountFields = {
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  };
  const interactionFields = {
    siloItemId: 'like-1',
    kind: 'like-of',
    authorIdentity: '@bob@fake.example',
    body: 'What a lovely post.',
    publishedAt: now,
    links: [],
    contentHash: 'hash-1',
  } as const;

  const user = await repo.createUser({ meUrl: `${OWN}/` });
  await repo.addOwnSite(user.id, 'own.example', now);
  results.push(await message(() => repo.addOwnSite(user.id, 'own.example', now)));

  const account = await repo.createSiloAccount({ userId: user.id, ...accountFields });
  results.push(await message(() => repo.createSiloAccount({ userId: user.id, ...accountFields })));

  const interaction = await repo.createInteraction({
    userId: user.id,
    siloAccountId: account.id,
    ...interactionFields,
  });
  results.push(
    await message(() =>
      repo.createInteraction({
        userId: user.id,
        siloAccountId: account.id,
        ...interactionFields,
      }),
    ),
  );

  await repo.createSourcePage({
    userId: user.id,
    interactionId: interaction.id,
    opaqueId: 'opaque-1',
    state: 'live',
  });
  results.push(
    await message(() =>
      repo.createSourcePage({
        userId: user.id,
        interactionId: interaction.id,
        opaqueId: 'opaque-2',
        state: 'live',
      }),
    ),
  );

  const other = await repo.createInteraction({
    userId: user.id,
    siloAccountId: account.id,
    ...interactionFields,
    siloItemId: 'like-2',
  });
  results.push(
    await message(() =>
      repo.createSourcePage({
        userId: user.id,
        interactionId: other.id,
        opaqueId: 'opaque-1',
        state: 'live',
      }),
    ),
  );

  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const targetFields = { sourcePageId: page.id, state: 'unsent', attempts: 0 } as const;
  await repo.createTarget({
    userId: user.id,
    ...targetFields,
    targetUrl: `${OWN}/post/1`,
  });
  results.push(
    await message(() =>
      repo.createTarget({ userId: user.id, ...targetFields, targetUrl: `${OWN}/post/1` }),
    ),
  );

  return results;
}

test('two writes issued at the same time both commit', async (t) => {
  const { open } = storage(t);
  const repo = open();

  const user = await repo.createUser({ meUrl: `${OWN}/` });
  const account = await repo.createSiloAccount({
    userId: user.id,
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  const page = await repo.createSourcePage({
    userId: user.id,
    interactionId: (
      await repo.createInteraction({
        userId: user.id,
        siloAccountId: account.id,
        siloItemId: 'reply-1',
        kind: 'in-reply-to',
        authorIdentity: '@bob@fake.example',
        body: 'I disagree, slightly.',
        publishedAt: new Date('2026-01-01T00:00:00.000Z'),
        links: [],
        contentHash: 'hash-1',
      })
    ).id,
    opaqueId: 'opaque-1',
    state: 'live',
  });

  const [one, two] = await Promise.all([
    repo.createTarget({
      userId: user.id,
      sourcePageId: page.id,
      targetUrl: `${OWN}/post/1`,
      state: 'unsent',
      attempts: 0,
    }),
    repo.createTarget({
      userId: user.id,
      sourcePageId: page.id,
      targetUrl: `${OWN}/post/2`,
      state: 'unsent',
      attempts: 0,
    }),
  ]);

  assert.notEqual(one.id, two.id);
  assert.deepEqual(
    (await repo.listTargets(page.id)).map((target) => target.targetUrl),
    [`${OWN}/post/1`, `${OWN}/post/2`],
    'both committed, in submission order, with no lock error',
  );
});

/** Move the marker to a version this build does not know, as a newer build would. */
function setSchemaVersion(file: string, version: number): void {
  withRawDatabase(file, (db) => {
    db.exec(`PRAGMA user_version = ${version}`);
  });
}

/** Read the schema marker straight out of the file, bypassing the repository. */
function schemaMarker(file: string): number {
  return withRawDatabase(file, (db) => {
    const held = db.prepare('PRAGMA user_version').get()?.['user_version'];
    if (typeof held !== 'number') {
      throw new Error(`no schema marker in ${file}`);
    }
    return held;
  });
}

function withRawDatabase<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return run(db);
  } finally {
    db.close();
  }
}
