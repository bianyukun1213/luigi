import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../src/cli.ts';
import { parseConfiguration } from '../../src/config/configuration.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  REQUIRED_COMMAND_MESSAGES,
  REQUIRED_EXTENSIONS,
} from '../support/fixtures/command-message-fixtures.ts';
import {
  TelegramHistoryBundleError,
  parseTelegramHistoryBundle,
} from '../../src/extensions/telegram-history.ts';
import { TELEGRAM_EXTENSION_ID, telegramExtension } from '../../src/extensions/telegram.ts';
import {
  adminEnvironment,
  serviceEnvironment,
  testCredentialCipher,
} from '../support/harness/harness.ts';
import { ScriptedTransport } from '../support/doubles/test-doubles.ts';
import type { SiloAccountRecord } from '../../src/repository/interface.ts';
import { startService } from '../../src/service/service.ts';
import type { ConfiguredService } from '../../src/service/service.ts';

/**
 * Ticket 58: `luigi telegram import <bundle.zip> [--account <id>] [--yes]`.
 * These tests observe the CLI through a real running service (real Telegram
 * extension, pipeline, repository and REST routes) and through an injected
 * fetch for responses a ten-minute preview cannot reach quickly.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = join(HERE, '../../contracts/telegram-history-bundle/v2');
const KEY_ENV = serviceEnvironment();
const ADMIN_TOKEN = 'management-secret';
const FIRST_BOT_TOKEN = '123456:SYNTHETIC-FIRST';
const SECOND_BOT_TOKEN = '654321:SYNTHETIC-SECOND';

function fixturePath(valid: boolean, name: string): string {
  return valid
    ? join(CONTRACT_DIR, 'valid', name, 'bundle.zip')
    : join(CONTRACT_DIR, 'invalid', `${name}.zip`);
}

function placeBundle(directory: string, fileName: string, source: string): string {
  const target = join(directory, fileName);
  writeFileSync(target, readFileSync(source));
  return target;
}

const botFetch: typeof globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  const match = /^\/bot([^/]+)\/(getMe|getUpdates)$/.exec(url.pathname);
  if (match !== null) {
    const numeric = Number((match[1] ?? '').split(':')[0]);
    const id = Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 900_000_000;
    if (match[2] === 'getMe') {
      return Response.json({
        ok: true,
        result: {
          id,
          is_bot: true,
          first_name: 'Luigi',
          username: `luigi_${id}_bot`,
        },
      });
    }
    return Response.json({ ok: true, result: [] });
  }
  return Response.json(
    { ok: false, error_code: 400, description: `unexpected Bot API call ${url}` },
    { status: 400 },
  );
};

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(
  argv: readonly string[],
  options: {
    readonly cwd: string;
    readonly stdin?: string;
    readonly fetch?: typeof globalThis.fetch;
  },
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd: options.cwd,
    env: KEY_ENV,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return { code, stdout, stderr };
}

async function startConfigured(
  t: TestContext,
): Promise<{ service: ConfiguredService; clientConfigPath: string; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-cli-'));
  const dataDirectory = join(directory, 'data');
  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['example.test'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    { env: adminEnvironment(ADMIN_TOKEN) },
  );
  const registry = new ExtensionRegistry();
  registry.register(telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES }));
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: botFetch,
    deliveryIntervalMs: 60_000,
    idleSleepMs: 60_000,
  });
  t.after(async () => {
    await service.stop();
    await removeScratchDirectory(directory);
  });
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({
      ownSites: ['example.test'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return { service, clientConfigPath, directory };
}

async function connectBot(
  service: ConfiguredService,
  token: string,
): Promise<SiloAccountRecord> {
  return service.pipeline.connectAccount({
    extensionId: TELEGRAM_EXTENSION_ID,
    credential: token,
  });
}

function previewLines(
  importId: string,
  account: SiloAccountRecord,
  values: {
    readonly messages: number;
    readonly threads: number;
    readonly recognizedPosts: number;
    readonly directComments: number;
    readonly automaticForwardRoots: number;
    readonly nestedReplies: number;
    readonly skippedExisting: number;
    readonly ignored: number;
    readonly blocked: number;
    readonly sourcePagesToCreate: number;
    readonly targetsToCreate: number;
  },
): string {
  return [
    `telegram history import preview ${importId} for account ${account.id} (telegram ${account.identity.accountId})`,
    `messages: ${values.messages}`,
    `threads: ${values.threads}`,
    `recognized channel posts: ${values.recognizedPosts}`,
    `direct comments: ${values.directComments}`,
    `automatic forward roots: ${values.automaticForwardRoots}`,
    `nested replies: ${values.nestedReplies}`,
    `skipped existing: ${values.skippedExisting}`,
    `ignored: ${values.ignored}`,
    `blocked: ${values.blocked}`,
    `source pages to create: ${values.sourcePagesToCreate}`,
    `targets to create: ${values.targetsToCreate}`,
    'requested range: since=1797800000 until=1797802000 minPostId=501 maxPostId=501',
    'coverage: complete=yes oldestPostId=501 newestPostId=501 oldestPostAt=1797800500 newestPostAt=1797800500',
    'avatars: available=0 none=1 unavailable=1 files=0',
    '',
  ].join('\n');
}

const boundedPrivatePreview = {
  messages: 2,
  threads: 1,
  recognizedPosts: 1,
  directComments: 1,
  automaticForwardRoots: 1,
  nestedReplies: 0,
  skippedExisting: 0,
  ignored: 1,
  blocked: 0,
  sourcePagesToCreate: 1,
  targetsToCreate: 2,
} as const;

function committedLines(
  importId: string,
  account: SiloAccountRecord,
  values: {
    readonly created: number;
    readonly skippedExisting: number;
    readonly blocked: number;
    readonly ignored: number;
    readonly sourcePagesCreated: number;
    readonly targetsQueued: number;
  },
): string {
  return [
    `telegram history import committed ${importId} for account ${account.id} (telegram ${account.identity.accountId})`,
    `created: ${values.created}`,
    `skipped existing: ${values.skippedExisting}`,
    `blocked: ${values.blocked}`,
    `ignored: ${values.ignored}`,
    `source pages created: ${values.sourcePagesCreated}`,
    `targets queued: ${values.targetsQueued}`,
    '',
  ].join('\n');
}

test('telegram import previews, prompts for confirmation and commits with exact output', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  const account = await connectBot(service, FIRST_BOT_TOKEN);
  placeBundle(
    directory,
    'bundle.zip',
    fixturePath(true, 'bounded-private-channel'),
  );

  const result = await cli(
    ['telegram', 'import', 'bundle.zip', '--config', clientConfigPath],
    { cwd: directory, stdin: 'y\n' },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const idMatch = /^telegram history import preview (\S+) for account /m.exec(result.stdout);
  assert.ok(idMatch !== null, result.stdout);
  const importId = idMatch[1] as string;
  assert.equal(
    result.stdout,
    previewLines(importId, account, boundedPrivatePreview) +
      'Commit this Telegram history import? [y/N] ' +
      committedLines(importId, account, {
        created: 1,
        skippedExisting: 0,
        blocked: 0,
        ignored: 1,
        sourcePagesCreated: 1,
        targetsQueued: 2,
      }),
  );
  const interactions = await service.repository.listInteractions(account.id);
  assert.equal(interactions.length, 1);
  assert.equal(interactions[0]?.siloItemId, 'comment:-1002000000012:91');
});

test('--yes skips confirmation and a no answer cancels without committing', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  const account = await connectBot(service, FIRST_BOT_TOKEN);
  placeBundle(directory, 'bundle.zip', fixturePath(true, 'bounded-private-channel'));

  const declined = await cli(
    ['telegram', 'import', 'bundle.zip', '--config', clientConfigPath],
    { cwd: directory, stdin: 'n\n' },
  );
  assert.equal(declined.code, 0);
  assert.equal(declined.stderr, '');
  assert.ok(declined.stdout.endsWith('Commit this Telegram history import? [y/N] telegram history import cancelled\n'));
  assert.equal((await service.repository.listInteractions(account.id)).length, 0);

  const noInput = await cli(
    ['telegram', 'import', 'bundle.zip', '--config', clientConfigPath],
    { cwd: directory, stdin: '' },
  );
  assert.equal(noInput.code, 1);
  const noInputId = /^telegram history import preview (\S+) for account /m.exec(noInput.stdout);
  assert.ok(noInputId !== null, noInput.stdout);
  assert.equal(
    noInput.stdout,
    previewLines(noInputId[1] as string, account, boundedPrivatePreview) +
      'Commit this Telegram history import? [y/N] ',
  );
  assert.equal(
    noInput.stderr,
    'luigi: no confirmation was provided on stdin; pass --yes to commit the import without prompting\n',
  );
  assert.equal((await service.repository.listInteractions(account.id)).length, 0);

  const forced = await cli(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(forced.stderr, '');
  assert.ok(!forced.stdout.includes('Commit this Telegram history import?'));
  const idMatch = /^telegram history import preview (\S+) for account /m.exec(forced.stdout);
  assert.ok(idMatch !== null, forced.stdout);
  const importId = idMatch[1] as string;
  assert.equal(
    forced.stdout,
    previewLines(importId, account, boundedPrivatePreview) +
      committedLines(importId, account, {
        created: 1,
        skippedExisting: 0,
        blocked: 0,
        ignored: 1,
        sourcePagesCreated: 1,
        targetsQueued: 2,
      }),
  );
  assert.equal((await service.repository.listInteractions(account.id)).length, 1);
});

test('account selection defaults one connected Telegram account and requires --account for several', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  placeBundle(directory, 'bundle.zip', fixturePath(true, 'bounded-private-channel'));

  const missing = await cli(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.equal(
    missing.stderr,
    'luigi: no connected Telegram account; connect one with `luigi connect telegram`\n',
  );

  const first = await connectBot(service, FIRST_BOT_TOKEN);
  const second = await connectBot(service, SECOND_BOT_TOKEN);
  const ambiguous = await cli(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(ambiguous.code, 1);
  assert.equal(ambiguous.stdout, '');
  assert.equal(
    ambiguous.stderr,
    `luigi: multiple connected Telegram accounts; choose one with --account: ${first.id}, ${second.id}\n`,
  );

  const explicitWrong = await cli(
    [
      'telegram',
      'import',
      'bundle.zip',
      '--account',
      'missing',
      '--yes',
      '--config',
      clientConfigPath,
    ],
    { cwd: directory },
  );
  assert.equal(explicitWrong.code, 1);
  assert.equal(explicitWrong.stdout, '');
  assert.equal(explicitWrong.stderr, 'luigi: no such silo account: missing\n');

  const other = await service.repository.createSiloAccount({
    extensionId: 'mastodon',
    identity: { accountId: '@alice@mastodon.example', displayName: 'Alice' },
    credential: testCredentialCipher().encrypt('synthetic-mastodon-token'),
  });
  const wrongExtension = await cli(
    [
      'telegram',
      'import',
      'bundle.zip',
      '--account',
      other.id,
      '--yes',
      '--config',
      clientConfigPath,
    ],
    { cwd: directory },
  );
  assert.equal(wrongExtension.code, 1);
  assert.equal(wrongExtension.stdout, '');
  assert.equal(
    wrongExtension.stderr,
    `luigi: silo account ${other.id} is not a Telegram account\n`,
  );

  const selected = await cli(
    [
      'telegram',
      'import',
      'bundle.zip',
      '--account',
      second.id,
      '--yes',
      '--config',
      clientConfigPath,
    ],
    { cwd: directory },
  );
  assert.equal(selected.code, 0, selected.stderr);
  assert.ok(selected.stdout.includes(`for account ${second.id} (telegram telegram:private:654321)\n`));
  assert.equal((await service.repository.listInteractions(first.id)).length, 0);
  assert.equal((await service.repository.listInteractions(second.id)).length, 1);

  await service.pipeline.disconnectAccount(second.id);
  const disconnected = await cli(
    [
      'telegram',
      'import',
      'bundle.zip',
      '--account',
      second.id,
      '--yes',
      '--config',
      clientConfigPath,
    ],
    { cwd: directory },
  );
  assert.equal(disconnected.code, 1);
  assert.equal(disconnected.stdout, '');
  assert.equal(
    disconnected.stderr,
    `luigi: silo account ${second.id} is not connected\n`,
  );
});

test('malformed, incomplete and invalid-avatar bundles exit non-zero with the domain message', async (t) => {
  const { service, clientConfigPath, directory } = await startConfigured(t);
  const account = await connectBot(service, FIRST_BOT_TOKEN);
  for (const name of ['not-a-zip', 'incomplete-coverage', 'avatar-unsupported-bytes']) {
    const bytes = readFileSync(fixturePath(false, name));
    let expectedMessage = '';
    try {
      parseTelegramHistoryBundle(bytes);
      assert.fail(`${name} should fail validation`);
    } catch (error) {
      assert.ok(error instanceof TelegramHistoryBundleError);
      expectedMessage = error.message;
    }
    placeBundle(directory, `${name}.zip`, fixturePath(false, name));
    const result = await cli(
      [
        'telegram',
        'import',
        `${name}.zip`,
        '--yes',
        '--config',
        clientConfigPath,
      ],
      { cwd: directory },
    );
    assert.equal(result.code, 1, name);
    assert.equal(result.stdout, '', name);
    assert.equal(result.stderr, `luigi: ${expectedMessage}\n`, name);
  }
  assert.equal((await service.repository.listInteractions(account.id)).length, 0);

  const absent = await cli(
    ['telegram', 'import', 'missing.zip', '--yes', '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(absent.code, 1);
  assert.equal(absent.stdout, '');
  assert.ok(
    absent.stderr.startsWith(
      `luigi: cannot read Telegram history bundle ${join(directory, 'missing.zip')}: `,
    ),
    absent.stderr,
  );

  const noFile = await cli(
    ['telegram', 'import', '--yes', '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(noFile.code, 1);
  assert.equal(noFile.stdout, '');
  assert.equal(
    noFile.stderr,
    "error: missing required argument 'bundle.zip'\n",
  );
});

function injectedConfig(directory: string): string {
  const configPath = join(directory, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['example.test'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: '127.0.0.1:1',
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return configPath;
}

const INJECTED_ACCOUNT = {
  id: 'acc-telegram',
  extensionId: 'telegram',
  identity: { accountId: 'telegram:private:123456', displayName: 'Luigi' },
  createdAt: '2026-01-01T00:00:00.000Z',
  connected: true,
};

const INJECTED_PREVIEW = {
  id: 'preview-1',
  accountId: 'acc-telegram',
  status: 'previewed',
  expiresAt: '2026-01-01T00:10:00.000Z',
  summary: {
    messages: 0,
    threads: 0,
    recognizedPosts: 0,
    directComments: 0,
    automaticForwardRoots: 0,
    nestedReplies: 0,
    ignored: 0,
    skippedExisting: 0,
    blocked: 0,
    sourcePagesToCreate: 0,
    targetsToCreate: 0,
    rangeCoverage: {
      requested: { since: null, until: null, minPostId: null, maxPostId: null },
      coverage: {
        complete: true,
        oldestPostId: null,
        newestPostId: null,
        oldestPostAt: null,
        newestPostAt: null,
      },
    },
    avatarAvailability: { available: 0, none: 0, unavailable: 0, files: 0 },
  },
};

test('CLI uploads the raw ZIP with bearer auth and preserves 413 and 409 API messages', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-cli-'));
  t.after(() => removeScratchDirectory(directory));
  const configPath = injectedConfig(directory);
  const zipBytes = Buffer.from('synthetic bundle bytes');
  writeFileSync(join(directory, 'bundle.zip'), zipBytes);

  interface RecordedCall {
    readonly method: string;
    readonly path: string;
    readonly authorization: string | null;
    readonly contentType: string | null;
    readonly body: Buffer | undefined;
  }

  async function runWith(
    uploadResponse: () => Response,
    commitResponse: () => Response,
  ): Promise<{ result: CliResult; calls: RecordedCall[] }> {
    const calls: RecordedCall[] = [];
    const injectedFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        path: `${url.pathname}${url.search}`,
        authorization: new Headers(init?.headers).get('authorization'),
        contentType: new Headers(init?.headers).get('content-type'),
        body:
          init?.body === undefined || init?.body === null
            ? undefined
            : Buffer.from(init.body as Uint8Array),
      });
      if (method === 'GET' && url.pathname === '/admin/api/health') {
        return Response.json({ status: 'ok' });
      }
      if (method === 'GET' && url.pathname === '/admin/api/silo-accounts') {
        return Response.json({ items: [INJECTED_ACCOUNT] });
      }
      if (method === 'POST' && url.pathname === '/admin/api/telegram/imports') {
        return uploadResponse();
      }
      if (
        method === 'POST' &&
        url.pathname === '/admin/api/telegram/imports/preview-1/commits'
      ) {
        return commitResponse();
      }
      return Response.json(
        { statusCode: 404, error: 'Not Found', message: 'unexpected test request' },
        { status: 404 },
      );
    };
    const result = await cli(
      ['telegram', 'import', 'bundle.zip', '--yes', '--config', configPath],
      { cwd: directory, fetch: injectedFetch },
    );
    return { result, calls };
  }

  const tooLarge = await runWith(
    () =>
      Response.json(
        {
          statusCode: 413,
          error: 'Payload Too Large',
          message: 'telegram history import requires an application/zip request body under 64 MiB',
        },
        { status: 413 },
      ),
    () => Response.json({}),
  );
  assert.equal(tooLarge.result.code, 1);
  assert.equal(tooLarge.result.stdout, '');
  assert.equal(
    tooLarge.result.stderr,
    'luigi: telegram history import requires an application/zip request body under 64 MiB\n',
  );
  const uploadCall = tooLarge.calls.find(
    (call) => call.method === 'POST' && call.path === '/admin/api/telegram/imports?accountId=acc-telegram',
  );
  assert.ok(uploadCall !== undefined);
  assert.equal(uploadCall.authorization, `Bearer ${ADMIN_TOKEN}`);
  assert.equal(uploadCall.contentType, 'application/zip');
  assert.ok(uploadCall.body?.equals(zipBytes));
  assert.equal(
    tooLarge.calls.some((call) => call.path.endsWith('/commits')),
    false,
  );

  const conflicted = await runWith(
    () => Response.json(INJECTED_PREVIEW, { status: 201 }),
    () =>
      Response.json(
        {
          statusCode: 409,
          error: 'Conflict',
          message: 'telegram import preview-1 was already committed',
        },
        { status: 409 },
      ),
  );
  assert.equal(conflicted.result.code, 1);
  assert.equal(conflicted.result.stderr, 'luigi: telegram import preview-1 was already committed\n');
  assert.ok(
    conflicted.result.stdout.startsWith('telegram history import preview preview-1 for account acc-telegram'),
  );
  assert.ok(!conflicted.result.stdout.includes('telegram history import committed'));
  const commitCall = conflicted.calls.find((call) =>
    call.path.endsWith('/admin/api/telegram/imports/preview-1/commits'),
  );
  assert.ok(commitCall !== undefined);
  assert.equal(commitCall.authorization, `Bearer ${ADMIN_TOKEN}`);

  const expired = await runWith(
    () => Response.json(INJECTED_PREVIEW, { status: 201 }),
    () =>
      Response.json(
        {
          statusCode: 404,
          error: 'Not Found',
          message: 'telegram import preview-1 expired; upload the bundle again to preview it',
        },
        { status: 404 },
      ),
  );
  assert.equal(expired.result.code, 1);
  assert.equal(
    expired.result.stderr,
    'luigi: telegram import preview-1 expired; upload the bundle again to preview it\n',
  );

  const committed = await runWith(
    () => Response.json(INJECTED_PREVIEW, { status: 201 }),
    () =>
      Response.json(
        {
          id: 'preview-1',
          accountId: 'acc-telegram',
          status: 'committed',
          summary: {
            created: 0,
            skippedExisting: 0,
            blocked: 0,
            ignored: 0,
            sourcePagesCreated: 0,
            targetsQueued: 0,
          },
        },
        { status: 200 },
      ),
  );
  assert.equal(committed.result.code, 0, committed.result.stderr);
  assert.ok(committed.result.stdout.includes('telegram history import committed preview-1 for account acc-telegram (telegram telegram:private:123456)\n'));
});

test('help documents the telegram import command', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-cli-help-'));
  t.after(() => removeScratchDirectory(directory));
  const configPath = injectedConfig(directory);

  let rootStdout = '';
  const rootCode = await runCli(['help', '--config', configPath], {
    cwd: directory,
    env: KEY_ENV,
    stdout: (text) => {
      rootStdout += text;
    },
    stderr: () => {},
  });
  assert.equal(rootCode, 0);
  assert.match(rootStdout, /^\s+telegram\s+manage the Telegram extension$/m);

  let stdout = '';
  const code = await runCli(['telegram', 'import', '--config', configPath, '--help'], {
    cwd: directory,
    env: KEY_ENV,
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
  });
  assert.equal(code, 0);
  assert.match(stdout, /^Usage: luigi telegram import \[options\] <bundle\.zip>$/m);
  assert.ok(stdout.includes('--account <id>'));
  assert.ok(stdout.includes('--yes'));
  assert.ok(stdout.includes('-c, --config <path>'));
});
