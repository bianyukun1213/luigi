import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderSourcePageHtml } from '../http/source-page-renderer.ts';
import { parseConfiguration } from '../config/configuration.ts';
import type { Configuration } from '../config/configuration.ts';
import { runCli } from '../cli.ts';
import { Pipeline } from '../core/pipeline.ts';
import type { CredentialFlow, SiloIdentity } from '../extension/interface.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import {
  adminEnvironment,
  serviceEnvironment,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { startServer } from '../fixtures/local-server.ts';
import type { RecordedRequest } from '../fixtures/local-server.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import type { Repository, SiloAccountRecord } from '../repository/interface.ts';
import { startService } from './service.ts';
import type { ConfiguredService } from './service.ts';

/**
 * Ticket 04: the CLI as a client of the running service.
 *
 * Every assertion is what a terminal user or the loopback listener sees: the
 * printed link and prompts, the Authorization header, stored state, and the
 * authorization callback completing an account.
 */

const KEY_ENV = serviceEnvironment();
const ADMIN_TOKEN = 'management-secret';

function tempDir(t: TestContext, prefix = 'luigi-cli-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function configuration(dataDirectory: string, overrides: Record<string, unknown> = {}): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
      ...overrides,
    }),
    { env: adminEnvironment(ADMIN_TOKEN) },
  );
}

interface IdentityExtensionOptions {
  readonly id?: string;
  readonly flow?: CredentialFlow;
  readonly identityFor?: (credential: string) => SiloIdentity;
  readonly pollBounds?: { minMs: number; maxMs: number };
}

/** A fake extension whose derived identity is a function of the credential. */
function identityExtension(options: IdentityExtensionOptions = {}): FakeExtension {
  const base = fakeExtension({
    id: options.id ?? 'fake',
    credentialFlow: options.flow ?? {
      kind: 'pasteToken',
      label: 'Paste the access token',
      hint: 'Find one under Settings > Access tokens.',
    },
    pollBounds: options.pollBounds ?? { minMs: 60_000, maxMs: 3_600_000 },
  });
  const extension: FakeExtension = {
    ...base,
    async deriveIdentity(ctx, credential) {
      base.log.record('deriveIdentity', [credential]);
      const identity = options.identityFor?.(credential) ?? {
        accountId: `@${credential}@fake.example`,
        displayName: credential,
      };
      void ctx;
      return identity;
    },
  };
  return extension;
}

function registryOf(...extensions: FakeExtension[]): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  for (const extension of extensions) {
    registry.register(extension);
  }
  return registry;
}

async function startConfigured(
  t: TestContext,
  extension: FakeExtension,
  options: {
    readonly idleSleepMs?: number;
    readonly deliveryIntervalMs?: number;
    readonly publicUrl?: string;
  } = {},
): Promise<{ service: ConfiguredService; clientConfigPath: string; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-'));
  const dataDirectory = join(directory, 'data');
  const publicUrl = options.publicUrl ?? 'https://public.example';
  const service = await startService({
    config: configuration(dataDirectory, { publicUrl }),
    credentialCipher: testCredentialCipher(),
    registry: registryOf(extension),
    transport: new ScriptedTransport(),
    deliveryIntervalMs: options.deliveryIntervalMs ?? 1_000,
    idleSleepMs: options.idleSleepMs,
  });
  t.after(async () => {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  // The service bound an ephemeral port; the CLI finds it through the same
  // configuration shape a real installation uses, at the actual address.
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl,
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  return { service, clientConfigPath, directory };
}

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
    readonly signal?: AbortSignal;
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
    stdin: options.stdin,
    signal: options.signal,
  });
  return { code, stdout, stderr };
}

function waitFor(
  predicate: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs = 5_000,
): { promise: Promise<void>; cancel(): void } {
  let cancelled = false;
  const promise = (async () => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (cancelled) return;
      if (await predicate()) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
    }
  })();
  return { promise, cancel: () => (cancelled = true) };
}

async function accountById(repo: Repository, id: string): Promise<SiloAccountRecord | undefined> {
  return repo.getSiloAccount(id);
}

test('admin routes require the management token from the Authorization header alone, and the link command prints the loopback management link', async (t) => {
  const extension = identityExtension();
  const { service, clientConfigPath, directory } = await startConfigured(t, extension);
  const base = `http://127.0.0.1:${service.address.port}`;

  const unauthenticated = await fetch(`${base}/admin/api/silo-accounts`);
  assert.equal(unauthenticated.status, 401);
  const wrong = await fetch(`${base}/admin/api/silo-accounts`, {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(wrong.status, 401);
  const rawHeader = await fetch(`${base}/admin/api/silo-accounts`, {
    headers: { authorization: ADMIN_TOKEN },
  });
  assert.equal(rawHeader.status, 200);
  const bearer = await fetch(`${base}/admin/api/extensions`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(bearer.status, 200);
  assert.equal(
    ((await bearer.json()) as { items: { id: string }[] }).items[0]?.id,
    'fake',
  );
  const source = await fetch(`${base}/i/unknown`);
  assert.equal(source.status, 404, 'source pages stay reachable with no management token');

  const linked = await cli(['link', '--config', clientConfigPath], { cwd: directory });
  assert.equal(linked.code, 0, linked.stderr);
  assert.equal(linked.stdout, `${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}\n`);

  const browserEntry = await fetch(`${base}/admin?token=${ADMIN_TOKEN}`, { redirect: 'manual' });
  assert.equal(browserEntry.status, 302);
  assert.equal(browserEntry.headers.get('location'), '/admin');
  const cookie = browserEntry.headers.get('set-cookie') ?? '';
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  const cookiePair = cookie.split(';')[0] ?? '';
  const page = await fetch(`${base}/admin`, { headers: { cookie: cookiePair } });
  assert.equal(page.status, 200);
  assert.equal((await page.text()).includes(ADMIN_TOKEN), false);
  const stillAuthenticated = await fetch(`${base}/admin?token=wrong`, {
    headers: { cookie: cookiePair },
    redirect: 'manual',
  });
  assert.equal(stillAuthenticated.status, 200, 'a bad query token does not defeat the cookie');
  const wrongHeaderWithCookie = await fetch(`${base}/admin`, {
    headers: { authorization: 'Bearer wrong', cookie: cookiePair },
  });
  assert.equal(wrongHeaderWithCookie.status, 200, 'a bad header does not defeat the cookie');
  const badQueryWithoutCookie = await fetch(`${base}/admin?token=wrong`, { redirect: 'manual' });
  assert.equal(badQueryWithoutCookie.status, 401);
});

test('with the service not running, CLI commands exit non-zero with a clear message', async (t) => {
  const directory = tempDir(t);
  // Reserve and release a loopback port so nothing is listening on it.
  const { createServer } = await import('node:net');
  const port = await new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(chosen));
    });
  });
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  for (const argv of [
    ['connect', 'fake', '--config', configPath],
    ['disconnect', 'anything', '--config', configPath],
    ['link', '--config', configPath],
  ]) {
    const result = await cli(argv, { cwd: directory, stdin: 'a-token\n' });
    assert.equal(result.code, 1, `${argv.join(' ')} exits non-zero`);
    assert.match(result.stderr, /not running/i);
    assert.match(result.stderr, /luigi serve --config/);
  }
});

test('every admin request the CLI makes carries the management token in its Authorization header', async (t) => {
  const directory = tempDir(t);
  const requests: RecordedRequest[] = [];
  const server = await startServer((request, response) => {
    requests.push(request);
    if (request.path === '/admin/api/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.path === '/admin/api/extensions') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          items: [
            {
              id: 'fake',
              displayName: 'Fake',
              credentialFlow: {
                kind: 'pasteToken',
                label: 'Token',
                hint: 'Get a token',
              },
            },
          ],
        }),
      );
      return;
    }
    if (request.path === '/admin/api/silo-accounts' && request.method === 'POST') {
      response.writeHead(201, {
        'content-type': 'application/json',
        location: '/admin/api/silo-accounts/rec-1',
      });
      response.end(
        JSON.stringify({
          id: 'rec-1',
          extensionId: 'fake',
          identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
          createdAt: new Date().toISOString(),
          connected: true,
        }),
      );
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ statusCode: 404, error: 'Not Found', message: 'not found' }));
  });
  t.after(() => server.close());
  const port = Number(new URL(server.origin).port);
  const configPath = join(directory, 'client.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const result = await cli(['connect', 'fake', '--config', configPath], {
    cwd: directory,
    stdin: 'alice-token\n',
  });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(requests.length >= 3, 'health, extension list, and connect were requested');
  assert.equal(
    requests.some(
      (request) => request.path === '/admin/api/silo-accounts' && request.method === 'POST',
    ),
    true,
    'connect posts the RESTful silo-account collection',
  );
  assert.equal(
    requests.some((request) => request.path.startsWith('/admin/api/accounts')),
    false,
    'the legacy accounts RPC path is never requested',
  );
  for (const request of requests) {
    assert.equal(
      request.headers.authorization,
      `Bearer ${ADMIN_TOKEN}`,
      `${request.method} ${request.path} carries the management token`,
    );
  }
});

test('the admin client reads the standard error message and ignores a non-standard error field', async (t) => {
  const directory = tempDir(t);
  let failure: Record<string, unknown> = {
    statusCode: 400,
    error: 'Bad Request',
    message: 'the standard rejection message',
  };
  const server = await startServer((_request, response) => {
    response.writeHead(Number(failure['statusCode']), { 'content-type': 'application/json' });
    response.end(JSON.stringify(failure));
  });
  t.after(() => server.close());
  const port = Number(new URL(server.origin).port);
  const configPath = join(directory, 'client.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const standard = await cli(['link', '--config', configPath], { cwd: directory });
  assert.equal(standard.code, 1);
  assert.equal(standard.stdout, '');
  assert.match(standard.stderr, /rejected the request \(400 the standard rejection message\)/);

  // A body that only carries the retired `{error: message}` shape has no
  // standard message to read, so the CLI falls back to the HTTP status.
  failure = { statusCode: 400, error: 'the non-standard error field is ignored' };
  const nonStandard = await cli(['link', '--config', configPath], { cwd: directory });
  assert.equal(nonStandard.code, 1);
  assert.equal(nonStandard.stdout, '');
  assert.equal(nonStandard.stderr.includes('the non-standard error field is ignored'), false);
  assert.match(nonStandard.stderr, /rejected the request \(400 HTTP 400\)/);
});

test('connecting through a paste-token flow shows its label and hint before reading the token, stores the identity, and polls immediately', async (t) => {
  const extension = identityExtension({
    flow: {
      kind: 'pasteToken',
      label: 'Paste the access token',
      hint: 'Find one under Settings > Access tokens.',
    },
    identityFor: () => ({ accountId: '@alice@fake.example', displayName: 'Alice' }),
  });
  const { service, clientConfigPath, directory } = await startConfigured(t, extension);
  let stdout = '';
  let stderr = '';
  let promptedBeforeInput = false;
  const input = new (await import('node:stream')).PassThrough();
  const codePromise = runCli(['connect', 'fake', '--config', clientConfigPath], {
    cwd: directory,
    env: KEY_ENV,
    stdout: (text) => {
      stdout += text;
      if (stdout.includes('Paste the access token: ')) {
        promptedBeforeInput = true;
        input.end('the-pasted-token\n');
      }
    },
    stderr: (text) => {
      stderr += text;
    },
    stdin: input,
  });
  const code = await codePromise;
  assert.equal(code, 0, stderr);
  assert.equal(promptedBeforeInput, true, 'the token was read only after the prompt appeared');
  const labelAt = stdout.indexOf('Paste the access token');
  const hintAt = stdout.indexOf('Find one under Settings > Access tokens.');
  const promptAt = stdout.indexOf('Paste the access token: ');
  assert.ok(labelAt !== -1 && hintAt !== -1 && promptAt !== -1);
  assert.ok(labelAt < hintAt, 'label appears before the hint');
  assert.ok(hintAt < promptAt, 'the hint appears before the prompt reads the token');
  assert.equal(stdout.includes('the-pasted-token'), false, 'the credential is not echoed');

  const [account] = await service.repository.listSiloAccounts();
  assert.ok(account !== undefined);
  assert.equal(account.extensionId, 'fake');
  assert.equal(account.identity.accountId, '@alice@fake.example');
  assert.equal(testCredentialCipher().decrypt(account.credential), 'the-pasted-token');
  await waitFor(async () => {
    const stored = await accountById(service.repository, account.id);
    return stored?.lastPolledAt !== undefined;
  }, 'the new account to be polled promptly').promise;
  const fetch = extension.log.calls.find((call) => call.method === 'fetchItems');
  assert.equal(fetch?.values[2], 'the-pasted-token');
});

test('connecting through a paste-bot-token flow shows label, hint, and registration URL before prompting', async (t) => {
  const extension = identityExtension({
    flow: {
      kind: 'pasteBotToken',
      label: 'Bot token',
      hint: 'Make the bot an administrator of your channel.',
      registrationUrl: 'https://t.me/BotFather',
    },
  });
  const { service, clientConfigPath, directory } = await startConfigured(t, extension);
  const result = await cli(['connect', 'fake', '--config', clientConfigPath], {
    cwd: directory,
    stdin: 'bot-secret\n',
  });
  assert.equal(result.code, 0, result.stderr);
  const labelAt = result.stdout.indexOf('Bot token');
  const hintAt = result.stdout.indexOf('Make the bot an administrator of your channel.');
  const registrationAt = result.stdout.indexOf('https://t.me/BotFather');
  const promptAt = result.stdout.indexOf('Bot token: ');
  assert.ok(labelAt !== -1 && hintAt !== -1 && registrationAt !== -1 && promptAt !== -1);
  assert.ok(labelAt < promptAt && hintAt < promptAt && registrationAt < promptAt);
  const accounts = await service.repository.listSiloAccounts();
  assert.equal(accounts.length, 1);
  assert.equal(testCredentialCipher().decrypt(accounts[0]!.credential), 'bot-secret');
});

test('two accounts on one extension with different identities both exist; reconnecting a known identity replaces its credential, clears faults, and resets the schedule', async (t) => {
  const identities: Record<string, string> = {
    'alice-token': '@alice@fake.example',
    'alice-fresh-token': '@alice@fake.example',
    'bob-token': '@bob@fake.example',
  };
  const extension = identityExtension({
    identityFor: (credential) => ({
      accountId: identities[credential] ?? `@${credential}@fake.example`,
      displayName: credential,
    }),
  });
  const { service, clientConfigPath, directory } = await startConfigured(t, extension);

  for (const token of ['alice-token', 'bob-token']) {
    const result = await cli(['connect', 'fake', '--config', clientConfigPath], {
      cwd: directory,
      stdin: `${token}\n`,
    });
    assert.equal(result.code, 0, result.stderr);
  }
  let accounts = await service.repository.listSiloAccounts();
  assert.equal(accounts.length, 2);
  assert.deepEqual(
    accounts.map((account) => account.identity.accountId).sort(),
    ['@alice@fake.example', '@bob@fake.example'],
  );
  const alice = accounts.find((account) => account.identity.accountId === '@alice@fake.example')!;
  const aliceCiphertext = alice.credential;

  // Put the account into every state a reconnect is supposed to clear, with a
  // schedule far in the future so an immediate poll is observable.
  const farFuture = new Date(Date.now() + 3_600_000);
  await service.repository.updateSiloAccount({
    ...alice,
    disabledAt: new Date(),
    credentialError: 'the stored credential could not be decrypted',
    nextPollAt: farFuture,
    pollIntervalMs: 60_000,
  });
  const pollsBefore = extension.log.calls.filter((call) => call.method === 'fetchItems').length;

  const reconnected = await cli(['connect', 'fake', '--config', clientConfigPath], {
    cwd: directory,
    stdin: 'alice-fresh-token\n',
  });
  assert.equal(reconnected.code, 0, reconnected.stderr);

  accounts = await service.repository.listSiloAccounts();
  assert.equal(accounts.length, 2, 'the same identity reconnects to one account');
  const aliceAfter = accounts.find((account) => account.identity.accountId === '@alice@fake.example')!;
  assert.equal(aliceAfter.id, alice.id);
  assert.notEqual(aliceAfter.credential, aliceCiphertext);
  assert.equal(testCredentialCipher().decrypt(aliceAfter.credential), 'alice-fresh-token');
  assert.equal(aliceAfter.disabledAt, undefined);
  assert.equal(aliceAfter.credentialError, undefined);
  await waitFor(
    () =>
      extension.log.calls.filter((call) => call.method === 'fetchItems').length > pollsBefore,
    'the reconnected account to poll promptly rather than wait for the old schedule',
  ).promise;
  const latest = await service.repository.getSiloAccount(alice.id);
  assert.equal(latest?.disabledAt, undefined);
  assert.equal(latest?.credentialError, undefined);
  const fetch = extension.log.calls
    .filter((call) => call.method === 'fetchItems')
    .at(-1);
  assert.equal(fetch?.values[2], 'alice-fresh-token');
});

test('disconnecting deletes the stored credential and stops polling, and reconnecting restores the same account', async (t) => {
  const identities: Record<string, string> = {
    'old-token': '@alice@fake.example',
    'new-token': '@alice@fake.example',
  };
  const extension = identityExtension({
    identityFor: (credential) => ({
      accountId: identities[credential] ?? `@${credential}@fake.example`,
      displayName: 'Alice',
    }),
  });
  const { service, clientConfigPath, directory } = await startConfigured(t, extension);
  const connected = await cli(['connect', 'fake', '--config', clientConfigPath], {
    cwd: directory,
    stdin: 'old-token\n',
  });
  assert.equal(connected.code, 0, connected.stderr);
  const [account] = await service.repository.listSiloAccounts();
  assert.ok(account !== undefined);
  await waitFor(async () => {
    const stored = await service.repository.getSiloAccount(account.id);
    return stored?.lastPolledAt !== undefined;
  }, 'the account to poll once before disconnecting').promise;

  const disconnected = await cli(
    ['disconnect', '@alice@fake.example', '--config', clientConfigPath],
    { cwd: directory },
  );
  assert.equal(disconnected.code, 0, disconnected.stderr);
  const after = await service.repository.getSiloAccount(account.id);
  assert.ok(after !== undefined, 'the account record and its history survive disconnect');
  assert.equal(after.credential, '', 'the stored credential is gone');
  assert.ok(after.disabledAt instanceof Date, 'the account is stopped');
  assert.match(after.disabledReason ?? '', /disconnected/i, 'and says why it is disabled');
  const fetchCount = extension.log.calls.filter((call) => call.method === 'fetchItems').length;
  await service.scheduler.tick();
  assert.equal(
    extension.log.calls.filter((call) => call.method === 'fetchItems').length,
    fetchCount,
    'a disconnected account is never polled again',
  );

  const reconnected = await cli(['connect', 'fake', '--config', clientConfigPath], {
    cwd: directory,
    stdin: 'new-token\n',
  });
  assert.equal(reconnected.code, 0, reconnected.stderr);
  const restored = await service.repository.getSiloAccount(account.id);
  assert.equal(restored?.disabledAt, undefined);
  assert.equal(restored?.disabledReason, undefined);
  assert.equal(testCredentialCipher().decrypt(restored?.credential ?? ''), 'new-token');
  await waitFor(
    () => extension.log.calls.filter((call) => call.method === 'fetchItems').length > fetchCount,
    'the reconnected account to poll again',
  ).promise;
});

test('a redirect flow under a public subdirectory uses the prefixed admin API and loopback callback', async (t) => {
  let authorizationServerOrigin = '';
  const authServer = await startServer((request, response) => {
    const url = new URL(request.path, authorizationServerOrigin);
    if (url.pathname === '/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state');
      if (redirectUri === null) throw new Error('missing redirect_uri');
      const target = new URL(redirectUri);
      target.searchParams.set('code', 'authorization-code-1');
      if (state !== null) target.searchParams.set('state', state);
      response.writeHead(302, { location: target.toString() });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });
  t.after(() => authServer.close());
  authorizationServerOrigin = authServer.origin;

  const extension = identityExtension({
    flow: {
      kind: 'redirect',
      startUrl: `${authServer.origin}/authorize`,
      scopes: ['read:accounts', 'read:statuses'],
    },
  });
  const { service, clientConfigPath, directory } = await startConfigured(t, extension, {
    publicUrl: 'https://public.example/luigi',
  });
  let stdout = '';
  let stderr = '';
  const codePromise = runCli(['connect', 'fake', '--config', clientConfigPath], {
    cwd: directory,
    env: KEY_ENV,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });

  let authorizationUrl: string | undefined;
  await waitFor(() => {
    const match = /https?:\/\/\S+/.exec(stdout);
    authorizationUrl = match?.[0];
    return authorizationUrl !== undefined;
  }, 'the authorization URL to be printed').promise;
  const parsed = new URL(authorizationUrl as string);
  assert.equal(parsed.origin + parsed.pathname, `${authServer.origin}/authorize`);
  assert.equal(parsed.searchParams.get('scope'), 'read:accounts read:statuses');
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  const redirectUri = parsed.searchParams.get('redirect_uri');
  if (redirectUri === null) throw new Error('missing redirect_uri');
  assert.ok(redirectUri.startsWith('http://127.0.0.1:'));
  assert.equal(new URL(redirectUri).pathname, '/luigi/admin/oauth/callback');
  assert.ok(parsed.searchParams.get('state'));

  const authorizeResponse = await fetch(parsed, { redirect: 'manual' });
  assert.equal(authorizeResponse.status, 302);
  const callbackLocation = authorizeResponse.headers.get('location');
  assert.ok(callbackLocation !== null);
  const callback = await fetch(callbackLocation);
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Account connected/);

  const code = await codePromise;
  assert.equal(code, 0, stderr);
  assert.match(stdout, /connected fake @authorization-code-1@fake\.example/);
  const [account] = await service.repository.listSiloAccounts();
  assert.ok(account !== undefined);
  assert.equal(account.extensionId, 'fake');
  assert.equal(account.identity.accountId, '@authorization-code-1@fake.example');
  assert.equal(testCredentialCipher().decrypt(account.credential), 'authorization-code-1');
  await waitFor(async () => {
    const stored = await service.repository.getSiloAccount(account.id);
    return stored?.lastPolledAt !== undefined;
  }, 'the newly connected redirect account to poll immediately').promise;
});

test('a redirect flow stores the credential its extension exchanges for the callback code', async (t) => {
  let authorizationServerOrigin = '';
  const authServer = await startServer((request, response) => {
    const url = new URL(request.path, authorizationServerOrigin);
    if (url.pathname === '/authorize') {
      const target = new URL(url.searchParams.get('redirect_uri') ?? '');
      target.searchParams.set('code', 'one-time-code');
      const state = url.searchParams.get('state');
      if (state !== null) target.searchParams.set('state', state);
      response.writeHead(302, { location: target.toString() });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });
  t.after(() => authServer.close());
  authorizationServerOrigin = authServer.origin;

  const base = identityExtension({
    id: 'exchanging',
    flow: {
      kind: 'redirect',
      startUrl: `${authServer.origin}/authorize`,
      scopes: ['read:accounts'],
    },
    identityFor: (credential) => ({
      accountId: `@${credential}@fake.example`,
      displayName: credential,
    }),
  });
  const exchanged: { code?: string; state?: string; redirectUri?: string } = {};
  const extension: FakeExtension = {
    ...base,
    async exchangeAuthorizationCode(_ctx, authorization) {
      exchanged.code = authorization.code;
      exchanged.state = authorization.state;
      exchanged.redirectUri = authorization.redirectUri;
      return 'access-token-from-exchange';
    },
  };
  const { service, clientConfigPath, directory } = await startConfigured(t, extension);
  let stdout = '';
  let stderr = '';
  const codePromise = runCli(['connect', 'exchanging', '--config', clientConfigPath], {
    cwd: directory,
    env: KEY_ENV,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });

  let authorizationUrl: string | undefined;
  await waitFor(() => {
    authorizationUrl = /https?:\/\/\S+/.exec(stdout)?.[0];
    return authorizationUrl !== undefined;
  }, 'the authorization URL to be printed').promise;
  const parsed = new URL(authorizationUrl as string);
  const authorizeResponse = await fetch(parsed, { redirect: 'manual' });
  assert.equal(authorizeResponse.status, 302);
  const callback = await fetch(authorizeResponse.headers.get('location') ?? '');
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Account connected/);

  assert.equal(await codePromise, 0, stderr);
  assert.equal(exchanged.code, 'one-time-code');
  assert.equal(exchanged.state, parsed.searchParams.get('state'));
  assert.equal(exchanged.redirectUri, parsed.searchParams.get('redirect_uri'));
  assert.match(stdout, /connected exchanging @access-token-from-exchange@fake\.example/);
  const [account] = await service.repository.listSiloAccounts();
  assert.equal(
    testCredentialCipher().decrypt(account?.credential ?? ''),
    'access-token-from-exchange',
  );
});

test('an admin request without a management token cannot complete a redirect or disconnect an account', async (t) => {
  const extension = identityExtension();
  const { service, directory } = await startConfigured(t, extension);
  const base = `http://127.0.0.1:${service.address.port}`;
  const seeded = await new Pipeline({
    repo: service.repository,
    registry: registryOf(extension),
    transport: new ScriptedTransport(),
    baseUrl: 'https://public.example',
    ownSites: ['own.example'],
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
  }).connectAccount({ extensionId: 'fake', credential: 'a-token' });

  const callbackWithoutState = await fetch(`${base}/admin/oauth/callback`);
  assert.equal(callbackWithoutState.status, 401);
  const disconnectWithoutToken = await fetch(
    `${base}/admin/api/silo-accounts/${encodeURIComponent(seeded.id)}/credential`,
    { method: 'DELETE' },
  );
  assert.equal(disconnectWithoutToken.status, 401);
  const stillThere = await service.repository.getSiloAccount(seeded.id);
  assert.notEqual(stillThere?.credential, '');
  assert.ok(seeded.id.length > 0);
  void directory;
});

test('redirect connect uses the authorization-flow resource, polls its item URL and preserves its prompt, URL and connected output', async (t) => {
  const directory = tempDir(t);
  const requests: RecordedRequest[] = [];
  let postedBody: unknown;
  let polls = 0;
  const flow = {
    id: 'flow-1',
    extensionId: 'oauth',
    status: 'pending',
    authorizationUrl: 'https://auth.example/authorize?state=state-1',
    redirectUri: 'http://127.0.0.1/admin/oauth/callback',
    state: 'state-1',
  };
  const server = await startServer((request, response) => {
    requests.push(request);
    if (request.path === '/admin/api/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (request.path === '/admin/api/extensions') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          items: [
            {
              id: 'oauth',
              displayName: 'OAuth',
              credentialFlow: {
                kind: 'redirect',
                startUrl: 'https://auth.example/authorize',
                scopes: ['read'],
              },
            },
          ],
        }),
      );
      return;
    }
    if (request.path === '/admin/api/authorization-flows' && request.method === 'POST') {
      postedBody = JSON.parse(request.body ?? 'null') as unknown;
      response.writeHead(201, {
        'content-type': 'application/json',
        location: '/admin/api/authorization-flows/flow-1',
      });
      response.end(JSON.stringify(flow));
      return;
    }
    if (request.path === '/admin/api/authorization-flows/flow-1' && request.method === 'GET') {
      polls += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          polls === 1
            ? flow
            : {
                ...flow,
                status: 'completed',
                account: {
                  id: 'rec-1',
                  extensionId: 'oauth',
                  identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
                  createdAt: new Date().toISOString(),
                  connected: true,
                },
              },
        ),
      );
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ statusCode: 404, error: 'Not Found', message: 'not found' }));
  });
  t.after(() => server.close());
  const port = Number(new URL(server.origin).port);
  const configPath = join(directory, 'client.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const result = await cli(['connect', 'oauth', '--config', configPath], { cwd: directory });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    result.stdout,
    'Open this URL to authorize OAuth:\n' +
      'https://auth.example/authorize?state=state-1\n' +
      'connected oauth @alice@fake.example (Alice, account rec-1)\n',
  );
  assert.deepEqual(postedBody, { extensionId: 'oauth' });
  assert.equal(polls, 2, 'the CLI polls the flow item until completion');
  assert.equal(
    requests.some((request) => request.path.includes('/api/connect/redirect')),
    false,
    'the legacy redirect route is never requested',
  );
  for (const request of requests) {
    assert.equal(request.headers.authorization, `Bearer ${ADMIN_TOKEN}`);
  }
});

test('disconnect lists the silo-account collection and deletes the credential resource with its preserved output', async (t) => {
  const directory = tempDir(t);
  const requests: RecordedRequest[] = [];
  const server = await startServer((request, response) => {
    requests.push(request);
    if (request.path === '/admin/api/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (request.path === '/admin/api/silo-accounts' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          items: [
            {
              id: 'rec-1',
              extensionId: 'fake',
              identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
              createdAt: new Date().toISOString(),
              connected: true,
            },
          ],
        }),
      );
      return;
    }
    if (
      request.path === '/admin/api/silo-accounts/rec-1/credential' &&
      request.method === 'DELETE'
    ) {
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ statusCode: 404, error: 'Not Found', message: 'not found' }));
  });
  t.after(() => server.close());
  const port = Number(new URL(server.origin).port);
  const configPath = join(directory, 'client.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const result = await cli(
    ['disconnect', '@alice@fake.example', '--config', configPath],
    { cwd: directory },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'disconnected fake @alice@fake.example (Alice, account rec-1)\n');
  assert.equal(
    requests.some(
      (request) =>
        request.path === '/admin/api/silo-accounts/rec-1/credential' &&
        request.method === 'DELETE',
    ),
    true,
    'disconnect deletes the credential subresource',
  );
  assert.equal(
    requests.some((request) => request.path.startsWith('/admin/api/accounts')),
    false,
    'the legacy account deletion path is never requested',
  );
  for (const request of requests) {
    assert.equal(request.headers.authorization, `Bearer ${ADMIN_TOKEN}`);
  }
});
