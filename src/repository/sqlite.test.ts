import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { countingIds } from '../fixtures/harness.ts';
import { INTERACTION_KINDS } from '../core/interaction-types.ts';
import type { InteractionRecord, Repository } from './interface.ts';
import { DELIVERY_STATES } from './interface.ts';
import { InMemoryRepository } from './memory.ts';
import { LATEST_SCHEMA_VERSION, SCHEMA_MIGRATIONS } from './migrations.ts';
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

  const account = await repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  assert.deepEqual(await repo.getSiloAccount(account.id), account);

  assert.ok(
    existsSync(`${repo.databaseFile}-wal`),
    'a write-ahead log appears beside it, which is what journal mode the store is in',
  );
});

test('a fresh database holds only the single-user tables, with no user or owner column', async (t) => {
  const { open } = storage(t);
  const repo = open();

  const tables = schemaObjectNames(repo.databaseFile, 'table');
  assert.deepEqual(tables, [
    'avatar_jobs',
    'crawled_pages',
    'discovery_state',
    'interactions',
    'silo_accounts',
    'source_pages',
    'syndication_mappings',
    'targets',
  ]);

  for (const table of tables) {
    const columns = withRawDatabase(repo.databaseFile, (db) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => String(row['name'])),
    );
    assert.equal(columns.includes('user_id'), false, `${table} carries no user id`);
    assert.equal(
      columns.some((name) => name === 'user' || name === 'owner_id' || name === 'owner'),
      false,
      `${table} carries no owner`,
    );
  }

  const indexes = schemaObjectNames(repo.databaseFile, 'index');
  assert.deepEqual(indexes, [
    'avatar_jobs_due',
    'interactions_account',
    'interactions_silo_item',
    'silo_accounts_identity',
    'syndication_mappings_own_site',
    'syndication_mappings_pair',
    'targets_due',
    'targets_pair',
  ]);
});

test('a database left by the multi-user schema is refused until its operator deletes it', async (t) => {
  const { dataDirectory, open } = storage(t);
  writeLegacyMultiUserDatabase(dataDirectory);

  assert.throws(() => open(), /multi-user[\s\S]*delete the data directory/);

  const tables = schemaObjectNames(join(dataDirectory, DEFAULT_DATABASE_FILE), 'table');
  assert.deepEqual(tables, ['own_sites', 'silo_accounts', 'users'], 'the old schema is untouched');

  rmSync(dataDirectory, { recursive: true, force: true });
  const recreated = open();
  assert.equal(recreated.schemaVersion, LATEST_SCHEMA_VERSION);
});

/** The tables or indexes a database file holds, without the SQLite internals. */
function schemaObjectNames(file: string, type: 'table' | 'index'): string[] {
  return withRawDatabase(file, (db) =>
    db
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = ? AND name NOT LIKE 'sqlite_%'
          ORDER BY name`,
      )
      .all(type)
      .map((row) => String(row['name'])),
  );
}

/** Leave a data directory as the pre-release multi-user build left it. */
function writeLegacyMultiUserDatabase(dataDirectory: string): void {
  mkdirSync(dataDirectory, { recursive: true });
  withRawDatabase(join(dataDirectory, DEFAULT_DATABASE_FILE), (db) => {
    db.exec(`
      CREATE TABLE users (
        id         TEXT PRIMARY KEY,
        me_url     TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE own_sites (
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        domain      TEXT NOT NULL,
        verified_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, domain)
      ) STRICT;
      CREATE TABLE silo_accounts (
        id               TEXT PRIMARY KEY,
        user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        extension_id     TEXT NOT NULL,
        identity_account TEXT NOT NULL,
        identity_json    TEXT NOT NULL,
        credential       TEXT NOT NULL,
        cursor           TEXT,
        last_polled_at   INTEGER,
        disabled_at      INTEGER,
        created_at       INTEGER NOT NULL
      ) STRICT;
      PRAGMA user_version = 1;
    `);
  });
}

test('opening a database that is already current changes nothing', async (t) => {
  const { open } = storage(t);
  const first = open();
  const account = await first.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  await first.close();

  const second = open();

  assert.equal(second.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.deepEqual(await second.getSiloAccount(account.id), account);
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

  const account = await repo.createSiloAccount({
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
    interactionId: first.id,
    opaqueId: 'opaque-1',
    state: 'live',
  });
  assert.equal((await repo.getSourcePage(page.id))?.state, 'live');
  for (const state of DELIVERY_STATES) {
    await repo.createTarget({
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
  assert.equal(overSqlite.length, 5, 'every constraint was actually reached');
  for (const [index, constraint] of [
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

  const account = await repo.createSiloAccount(accountFields);
  results.push(await message(() => repo.createSiloAccount(accountFields)));

  const interaction = await repo.createInteraction({
    siloAccountId: account.id,
    ...interactionFields,
  });
  results.push(
    await message(() =>
      repo.createInteraction({
        siloAccountId: account.id,
        ...interactionFields,
      }),
    ),
  );

  await repo.createSourcePage({
    interactionId: interaction.id,
    opaqueId: 'opaque-1',
    state: 'live',
  });
  results.push(
    await message(() =>
      repo.createSourcePage({
        interactionId: interaction.id,
        opaqueId: 'opaque-2',
        state: 'live',
      }),
    ),
  );

  const other = await repo.createInteraction({
    siloAccountId: account.id,
    ...interactionFields,
    siloItemId: 'like-2',
  });
  results.push(
    await message(() =>
      repo.createSourcePage({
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
    ...targetFields,
    targetUrl: `${OWN}/post/1`,
  });
  results.push(
    await message(() =>
      repo.createTarget({ ...targetFields, targetUrl: `${OWN}/post/1` }),
    ),
  );

  return results;
}

test('two writes issued at the same time both commit', async (t) => {
  const { open } = storage(t);
  const repo = open();

  const account = await repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  const page = await repo.createSourcePage({
    interactionId: (
      await repo.createInteraction({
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
      sourcePageId: page.id,
      targetUrl: `${OWN}/post/1`,
      state: 'unsent',
      attempts: 0,
    }),
    repo.createTarget({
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

test('silo account uniqueness is global on extension and identity account', async (t) => {
  const { open } = storage(t);
  const sqlite = open();
  const memory = new InMemoryRepository({ newId: countingIds('rec') });

  for (const repo of [sqlite, memory]) {
    const alice = { accountId: '@alice@fake.example', displayName: 'Alice' };
    const first = await repo.createSiloAccount({
      extensionId: 'fake',
      identity: alice,
      credential: 'one',
    });
    const anotherIdentity = await repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@bob@fake.example', displayName: 'Bob' },
      credential: 'two',
    });
    const anotherExtension = await repo.createSiloAccount({
      extensionId: 'other',
      identity: alice,
      credential: 'three',
    });

    const all = await repo.listSiloAccounts();
    assert.equal(all.length, 3, 'one instance holds accounts on several extensions');
    assert.equal(new Set([first.id, anotherIdentity.id, anotherExtension.id]).size, 3);

    await assert.rejects(
      () =>
        repo.createSiloAccount({
          extensionId: 'fake',
          identity: alice,
          credential: 'again',
        }),
      /silo account already recorded: fake @alice@fake\.example/,
      'the same identity on the same extension is one account',
    );
  }
});

test('both implementations round-trip the nullable author profile and clear it with undefined', async (t) => {
  const { open } = storage(t);
  for (const repo of [open(), new InMemoryRepository({ newId: countingIds('rec') })]) {
    const account = await repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'a-credential',
    });
    const created = await repo.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'reply-1',
      kind: 'in-reply-to',
      authorIdentity: '@bob@fake.example',
      body: 'A reply.',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-1',
      authorDisplayName: 'Bob B.',
      authorHandle: '@bob@fake.example',
      authorProfileUrl: 'https://fake.example/@bob',
    });

    const stored = await repo.getInteraction(created.id);
    assert.equal(stored?.authorDisplayName, 'Bob B.');
    assert.equal(stored?.authorHandle, '@bob@fake.example');
    assert.equal(stored?.authorProfileUrl, 'https://fake.example/@bob');
    assert.deepEqual(stored, created, 'a created record reads back identically');

    const listed = await repo.listInteractions(account.id);
    assert.equal(listed[0]?.authorDisplayName, 'Bob B.');
    assert.equal(listed[0]?.authorHandle, '@bob@fake.example');
    assert.equal(listed[0]?.authorProfileUrl, 'https://fake.example/@bob');
    const found = await repo.findInteractionBySiloItem(account.id, 'reply-1');
    assert.equal(found?.authorProfileUrl, 'https://fake.example/@bob');

    await repo.updateInteraction({
      ...created,
      authorDisplayName: 'Bobby',
      authorHandle: undefined,
      authorProfileUrl: undefined,
    });
    const cleared = await repo.getInteraction(created.id);
    assert.equal(cleared?.authorDisplayName, 'Bobby');
    assert.equal(cleared?.authorHandle, undefined, 'an empty field is stored as absent');
    assert.equal(cleared?.authorProfileUrl, undefined);
    assert.equal(cleared?.contentHash, created.contentHash);
  }
});

test('migration 7 adds nullable profile columns and leaves old rows without a profile', async (t) => {
  const { dataDirectory, open } = storage(t);
  const beforeProfile = open({
    migrations: SCHEMA_MIGRATIONS.filter((migration) => migration.version <= 6),
  });
  assert.equal(beforeProfile.schemaVersion, 6);
  await beforeProfile.close();

  // An interaction row as a version-6 build left it: no profile columns exist yet.
  withRawDatabase(join(dataDirectory, DEFAULT_DATABASE_FILE), (db) => {
    db.prepare(
      `INSERT INTO silo_accounts
         (id, extension_id, identity_account, identity_json, credential, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('old-account', 'fake', '@alice@fake.example', JSON.stringify({ accountId: '@alice@fake.example', displayName: 'Alice' }), 'credential', 1);
    db.prepare(
      `INSERT INTO interactions
         (id, silo_account_id, silo_item_id, kind, author_identity, body,
          silo_url, published_at, links_json, content_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('old-interaction', 'old-account', 'reply-1', 'in-reply-to', '@bob@fake.example', 'An old reply.', null, 1767225600000, '[]', 'old-hash', 1767225600000, 1767225600000);
  });

  const migrated = open();
  assert.equal(migrated.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(migrated.schemaVersion, 8);

  const old = await migrated.getInteraction('old-interaction');
  assert.equal(old?.authorIdentity, '@bob@fake.example');
  assert.equal(old?.body, 'An old reply.');
  assert.equal(old?.authorDisplayName, undefined);
  assert.equal(old?.authorHandle, undefined);
  assert.equal(old?.authorProfileUrl, undefined);
  assert.equal(old?.authorAvatarUrl, undefined);
  assert.equal(old?.avatarVersion, 0);

  // The columns are nullable and the new row shape round-trips after the upgrade.
  const account = await migrated.createSiloAccount({
    extensionId: 'other',
    identity: { accountId: '@alice@other.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  const fresh = await migrated.createInteraction({
    siloAccountId: account.id,
    siloItemId: 'like-1',
    kind: 'like-of',
    authorIdentity: '@carol@other.example',
    body: '',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: 'hash-2',
    authorDisplayName: 'Carol',
  });
  assert.equal((await migrated.getInteraction(fresh.id))?.authorDisplayName, 'Carol');
  assert.equal((await migrated.getInteraction('old-interaction'))?.authorDisplayName, undefined);
  await migrated.close();

  const reopened = open();
  assert.equal((await reopened.getInteraction('old-interaction'))?.authorHandle, undefined);
  assert.equal((await reopened.getInteraction(fresh.id))?.authorDisplayName, 'Carol');
});

test('a profile snapshot survives closing and reopening a real database', async (t) => {
  const { open } = storage(t);
  const first = open();
  const account = await first.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  const created = await first.createInteraction({
    siloAccountId: account.id,
    siloItemId: 'reply-1',
    kind: 'in-reply-to',
    authorIdentity: '@bob@fake.example',
    body: 'A reply.',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: 'hash-1',
    authorDisplayName: 'Bob B.',
    authorHandle: '@bob@fake.example',
    authorProfileUrl: 'https://fake.example/@bob',
  });
  await first.close();

  const second = open();
  assert.deepEqual(await second.getInteraction(created.id), created);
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
