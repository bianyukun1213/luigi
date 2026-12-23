import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { parseConfiguration } from '../../src/config/configuration.ts';
import { isLoopbackAddress } from '../../src/core/address-guard.ts';
import { Pipeline } from '../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { extensionClientSecretEnvName } from '../../src/extensions/environment.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  adminEnvironment,
  countingIds,
  item,
  link,
  serviceEnvironment,
  testCredentialCipher,
} from '../support/harness/harness.ts';
import { closedLoopbackPort } from '../support/harness/running-service.ts';
import { CollectingLogger, ScriptedTransport, stubFetch } from '../support/doubles/test-doubles.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { runCli } from '../../src/cli.ts';
import { startService } from '../../src/service/service.ts';

/**
 * Ticket 13: the deployment check. A fresh directory follows the documented
 * sample configuration and starts the real CLI process. Starting a second
 * process on that directory fails, and a restart never delivers a sent target a
 * second time.
 */

const APP = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
const REPO = join(import.meta.dirname, '..', '..');

/** How many fresh-port attempts the fixed-port deployment scenario gets. */
const MAX_DEPLOYMENT_ATTEMPTS = 5;

function isAddressInUse(error: unknown): boolean {
  return error instanceof Error && /EADDRINUSE|address already in use/i.test(error.message);
}

type ScenarioResult = { readonly kind: 'done' } | { readonly kind: 'address-in-use' };

/** Run the scenario again with a fresh port only when its first child loses the bind. */
async function retryOnAddressInUse(scenario: () => Promise<ScenarioResult>): Promise<void> {
  for (let attempt = 1; attempt <= MAX_DEPLOYMENT_ATTEMPTS; attempt += 1) {
    if ((await scenario()).kind === 'done') return;
  }
  throw new Error(`the fixed port stayed claimed after ${MAX_DEPLOYMENT_ATTEMPTS} fresh-port attempts`);
}

// Every extension in the sample that names an application client id needs its
// client secret in the environment (ADR-0028).
const SAMPLE = JSON.parse(
  readFileSync(join(REPO, 'luigi.config.example.json'), 'utf8'),
) as { extensions?: Record<string, unknown> };
const SAMPLE_SECRET_ENV: Record<string, string> = {};
for (const [id, value] of Object.entries(SAMPLE.extensions ?? {})) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
  if (!('clientId' in value)) continue;
  SAMPLE_SECRET_ENV[extensionClientSecretEnvName(id)] = 'deployment-extension-client-secret';
}

const KEY_ENV = {
  ...serviceEnvironment('deployment-management-token'),
  // The sample enables optional avatarStorage; its credentials come from the
  // environment and startup never probes the configured endpoint.
  AWS_ACCESS_KEY_ID: 'AKIADEPLOYMENTEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'SECRETDEPLOYMENTEXAMPLE',
  ...SAMPLE_SECRET_ENV,
};

interface ServeProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; stdout: string; stderr: string }>;
  output(): { stdout: string; stderr: string };
  listenUrl(): Promise<string>;
  kill(): Promise<void>;
}

function spawnServe(
  configPath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  cwd = REPO,
): ServeProcess {
  const args = configPath === undefined ? [APP, 'serve'] : [APP, 'serve', '--config', configPath];
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const exited = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveExit) => {
    child.once('exit', (code) => resolveExit({ code, stdout, stderr }));
  });
  return {
    child,
    exited,
    output: () => ({ stdout, stderr }),
    async listenUrl(): Promise<string> {
      const deadline = Date.now() + 8_000;
      for (;;) {
        const match = /listening on (http:\/\/[^\s]+)/.exec(stdout);
        if (match?.[1] !== undefined) return match[1];
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`serve exited before listening: ${stderr}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`serve did not listen in time; stdout=${stdout} stderr=${stderr}`);
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
      }
    },
    async kill(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await exited;
    },
  };
}

async function collectExit(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const code = await new Promise<number | null>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode) => resolveExit(exitCode));
  });
  return { code, stdout, stderr };
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
  }
}

test('the sample, default config path, and fresh-directory procedure start the real CLI, refuse a second process, and keep admin on loopback', async () => {
  await retryOnAddressInUse(async () => {
    const directory = mkdtempSync(join(tmpdir(), 'luigi-deploy-'));
    let first: ServeProcess | undefined;
    let third: ServeProcess | undefined;
    try {
      const sample = JSON.parse(
        readFileSync(join(REPO, 'luigi.config.example.json'), 'utf8'),
      ) as Record<string, unknown>;
      for (const setting of [
        'ownSites',
        'publicUrl',
        'dataDir',
        'listen',
        'extensions',
        'outboundProxy',
        'avatarStorage',
        'logging',
      ]) {
        assert.ok(setting in sample, `the complete sample names ${setting}`);
      }
      assert.equal('adminToken' in sample, false, 'the sample leaves the management token to the environment');
      for (const [id, value] of Object.entries(sample['extensions'] as Record<string, unknown>)) {
        assert.equal(typeof value, 'object', `the sample names extension ${id}`);
        assert.equal((value as Record<string, unknown>)['clientSecret'], undefined,
          `the sample leaves environment-only secrets out of extension ${id}`);
      }
      const port = await closedLoopbackPort();
      const configPath = join(directory, 'luigi.config.json');
      writeFileSync(
        configPath,
        JSON.stringify(
          {
            ...sample,
            ownSites: ['127.0.0.1'],
            publicUrl: `http://127.0.0.1:${port}`,
            dataDir: './data',
            listen: `127.0.0.1:${port}`,
          },
          null,
          2,
        ),
        'utf8',
      );

      // The documented default is ./luigi.config.json in the working directory.
      first = spawnServe(undefined, KEY_ENV, directory);
      let serviceUrl: string;
      try {
        serviceUrl = await first.listenUrl();
      } catch (error) {
        if (isAddressInUse(error)) return { kind: 'address-in-use' };
        throw error;
      }
      assert.equal(serviceUrl, `http://127.0.0.1:${port}`);
      assert.equal((await fetch(`${serviceUrl}/admin`)).status, 401);
      assert.equal((await fetch(`${serviceUrl}/admin/own-sites`)).status, 401);
      const unknownSource = await fetch(`${serviceUrl}/i/unknown`);
      assert.equal(unknownSource.status, 404);
      unknownSource.body?.cancel();

      const linkOut: string[] = [];
      const code = await runCli(['link', '--config', configPath], {
        cwd: directory,
        env: KEY_ENV,
        stdout: (text) => linkOut.push(text),
        stderr: () => {},
      });
      assert.equal(code, 0);
      const adminLink = linkOut.join('').trim();
      assert.match(adminLink, new RegExp(`^http://127\\.0\\.0\\.1:${port}/admin\\?token=deployment-management-token$`));

      const firstVisit = await fetch(adminLink, { redirect: 'manual' });
      assert.equal(firstVisit.status, 302);
      const setCookie = firstVisit.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      const cookie = setCookie.split(';')[0] ?? '';
      const ownSites = await fetch(`${serviceUrl}/admin/own-sites`, { headers: { cookie } });
      assert.equal(ownSites.status, 200);
      const ownSitesHtml = await ownSites.text();
      assert.match(ownSitesHtml, /data-own-sites-root/);
      assert.equal(ownSitesHtml.includes('127.0.0.1'), false, 'the shell carries no configured own sites');
      const ownSitesApi = await fetch(`${serviceUrl}/admin/api/own-sites`, { headers: { cookie } });
      assert.equal(ownSitesApi.status, 200);
      assert.deepEqual(await ownSitesApi.json(), { items: [{ domain: '127.0.0.1' }] });

      const second = spawn(process.execPath, [APP, 'serve'], {
        cwd: directory,
        env: { ...process.env, ...KEY_ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const secondExit = await collectExit(second);
      assert.notEqual(secondExit.code, 0);
      assert.match(secondExit.stderr, /in use/i);
      assert.equal((await fetch(`${serviceUrl}/i/still-alive`)).status, 404);

      await first.kill();
      first = undefined;
      third = spawnServe(undefined, KEY_ENV, directory);
      assert.equal(await third.listenUrl(), serviceUrl);
      assert.equal((await fetch(`${serviceUrl}/i/still-alive`)).status, 404);
      return { kind: 'done' };
    } finally {
      await first?.kill();
      await third?.kill();
      await removeScratchDirectory(directory);
    }
  });
});

test('the deployment retry gives the fixed-port scenario five fresh-port attempts', async () => {
  let attempts = 0;
  await assert.rejects(
    retryOnAddressInUse(async () => {
      attempts += 1;
      return { kind: 'address-in-use' };
    }),
    /5 fresh-port attempts/,
  );
  assert.equal(attempts, 5, 'the scenario ran once per allowed attempt');

  let retried = 0;
  await retryOnAddressInUse(async () => {
    retried += 1;
    return retried < 3 ? { kind: 'address-in-use' } : { kind: 'done' };
  });
  assert.equal(retried, 3, 'the first successful attempt ends the retry');
});

test('only an address bind collision is treated as retryable', () => {
  assert.equal(
    isAddressInUse(
      new Error('serve exited before listening: listen EADDRINUSE: address already in use 127.0.0.1:4000'),
    ),
    true,
  );
  assert.equal(
    isAddressInUse(
      new Error('serve exited before listening: data directory /tmp/x is already in use by another luigi process'),
    ),
    false,
    'the data-directory lock is not an address collision',
  );
  assert.equal(isAddressInUse(new Error('serve did not listen in time')), false);
  assert.equal(isAddressInUse('EADDRINUSE'), false);
});

test('the reverse-proxy samples expose only the source-page prefix and keep admin outside the proxy', () => {
  const caddy = readFileSync(join(REPO, 'docs', 'reverse-proxy', 'Caddyfile.example'), 'utf8');
  assert.match(caddy, /@source_pages path \/i\/\*/);
  assert.equal((caddy.match(/\breverse_proxy\b/g) ?? []).length, 1);
  assert.match(caddy, /@source_pages path \/i\/\*[\s\S]*?reverse_proxy 127\.0\.0\.1:8731/);
  assert.match(caddy, /handle \{\s*respond "Not Found" 404\s*\}/);
  assert.doesNotMatch(caddy, /(?:path|handle|reverse_proxy)[^\n]*\/admin/);

  const nginx = readFileSync(join(REPO, 'docs', 'reverse-proxy', 'nginx.conf.example'), 'utf8');
  assert.match(
    nginx,
    /location \^~ \/i\/ \{[\s\S]*?proxy_pass http:\/\/127\.0\.0\.1:8731;/,
  );
  assert.equal((nginx.match(/\bproxy_pass\b/g) ?? []).length, 1);
  assert.match(nginx, /location \/ \{[\s\S]*?return 404;/);
  assert.doesNotMatch(nginx, /location[^\n]*\/admin/);
  assert.doesNotMatch(nginx, /proxy_pass[^\n]*\/admin/);
});

test('the subdirectory proxy samples preserve the configured source prefix and keep admin outside the proxy', () => {
  const caddy = readFileSync(
    join(REPO, 'docs', 'reverse-proxy', 'Caddyfile.subpath.example'),
    'utf8',
  );
  assert.match(caddy, /@source_pages path \/luigi\/i\/\*/);
  assert.equal((caddy.match(/\breverse_proxy\b/g) ?? []).length, 1);
  assert.match(caddy, /@source_pages path \/luigi\/i\/\*[\s\S]*?reverse_proxy 127\.0\.0\.1:8731/);
  assert.match(caddy, /handle \{\s*respond "Not Found" 404\s*\}/);
  assert.doesNotMatch(caddy, /(?:path|handle|reverse_proxy)[^\n]*\/admin/);

  const nginx = readFileSync(
    join(REPO, 'docs', 'reverse-proxy', 'nginx.conf.subpath.example'),
    'utf8',
  );
  assert.match(
    nginx,
    /location \^~ \/luigi\/i\/ \{[\s\S]*?proxy_pass http:\/\/127\.0\.0\.1:8731;/,
  );
  assert.equal((nginx.match(/\bproxy_pass\b/g) ?? []).length, 1);
  assert.match(nginx, /location \/ \{[\s\S]*?return 404;/);
  assert.doesNotMatch(nginx, /location[^\n]*\/admin/);
  assert.doesNotMatch(nginx, /proxy_pass[^\n]*\/admin/);
});

async function seedDemoAccount(dataDirectory: string): Promise<void> {
  const repository = new SqliteRepository({ dataDirectory });
  try {
    const registry = new ExtensionRegistry();
    registry.register(fakeExtension({ id: 'fake' }));
    const pipeline = new Pipeline({
      repo: repository,
      registry,
      transport: new ScriptedTransport(),
      baseUrl: 'https://public.example',
      ownSites: ['own.example'],
      credentialCipher: testCredentialCipher(),
      sourcePageRenderer: renderSourcePageHtml,
      mintOpaqueId: countingIds('seed-page'),
      fetch: stubFetch(),
    });
    await pipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' });
  } finally {
    await repository.close();
  }
}

function deploymentConfig(dataDirectory: string) {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    { env: adminEnvironment('deployment-management-token') },
  );
}

test('a second process on a live data directory is refused and a restart does not double-deliver', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-once-'));
  const dataDirectory = join(directory, 'data');
  let first: Awaited<ReturnType<typeof startService>> | undefined;
  let restarted: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    await seedDemoAccount(dataDirectory);
    const configPath = join(directory, 'luigi.config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        ownSites: ['own.example'],
        publicUrl: 'https://public.example',
        dataDir: dataDirectory,
        listen: '127.0.0.1:0',
        extensions: REQUIRED_EXTENSIONS,
      }),
      'utf8',
    );
    const registry = new ExtensionRegistry();
    const extension = fakeExtension({
      id: 'fake',
      pollBounds: { minMs: 40, maxMs: 100 },
      items: [
        item({
          id: 'deliver-once',
          classified: 'like-of',
          links: [link('https://own.example/post/1')],
        }),
      ],
    });
    registry.register(extension);
    const transport = new ScriptedTransport();
    const lookup = async (hostname: string): Promise<readonly string[]> =>
      hostname === 'own.example' ? ['127.0.0.1'] : [];
    first = await startService({
      config: deploymentConfig(dataDirectory),
      credentialCipher: testCredentialCipher(),
      registry,
      transport,
      logger: new CollectingLogger(),
      fetch: stubFetch(),
      isAddressAllowed: isLoopbackAddress,
      lookup,
      random: () => 0.5,
      idleSleepMs: 15,
      deliveryIntervalMs: 15,
      discoveryIntervalMs: 60 * 60 * 1_000,
    });

    await waitFor(async () => {
      const account = (await first!.repository.listSiloAccounts())[0];
      if (account === undefined) return false;
      const interaction = (await first!.repository.listInteractions(account.id)).find(
        (entry) => entry.siloItemId === 'deliver-once',
      );
      if (interaction === undefined) return false;
      const page = await first!.repository.findSourcePageByInteraction(interaction.id);
      if (page === undefined) return false;
      const target = (await first!.repository.listTargets(page.id))[0];
      return target?.state === 'sent' && transport.requests.length === 1;
    }, 'the first delivery');

    const second = spawn(process.execPath, [APP, 'serve', '--config', configPath], {
      cwd: REPO,
      env: { ...process.env, ...KEY_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const secondExit = await collectExit(second);
    assert.notEqual(secondExit.code, 0);
    assert.match(secondExit.stderr, /in use/i);
    assert.equal(transport.requests.length, 1, 'the refused second process sent nothing');

    const accountBefore = (await first.repository.listSiloAccounts())[0];
    assert.ok(accountBefore?.lastPolledAt !== undefined);
    const interactionBefore = (await first.repository.listInteractions(accountBefore.id)).find(
      (entry) => entry.siloItemId === 'deliver-once',
    );
    assert.ok(interactionBefore !== undefined);
    const pageBefore = await first.repository.findSourcePageByInteraction(interactionBefore.id);
    assert.ok(pageBefore !== undefined);
    const targetBefore = (await first.repository.listTargets(pageBefore.id))[0];
    assert.equal(targetBefore?.attempts, 1);
    assert.equal(targetBefore?.state, 'sent');
    await first.stop();
    first = undefined;

    const afterRestartTransport = new ScriptedTransport();
    restarted = await startService({
      config: deploymentConfig(dataDirectory),
      credentialCipher: testCredentialCipher(),
      registry,
      transport: afterRestartTransport,
      logger: new CollectingLogger(),
      fetch: stubFetch(),
      isAddressAllowed: isLoopbackAddress,
      lookup,
      random: () => 0.5,
      idleSleepMs: 15,
      deliveryIntervalMs: 15,
      discoveryIntervalMs: 60 * 60 * 1_000,
    });
    await waitFor(async () => {
      const account = (await restarted!.repository.listSiloAccounts())[0];
      return (
        account?.lastPolledAt !== undefined &&
        account.lastPolledAt.getTime() > accountBefore.lastPolledAt!.getTime()
      );
    }, 'the restarted process to poll the same account');
    assert.equal(afterRestartTransport.requests.length, 0, 'the sent target stayed delivered');
    const targetAfter = await restarted.repository.getTarget(targetBefore?.id ?? '');
    assert.equal(targetAfter?.state, 'sent');
    assert.equal(targetAfter?.attempts, 1);
  } finally {
    await restarted?.stop();
    await first?.stop();
    await removeScratchDirectory(directory);
  }
});
