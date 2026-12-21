#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { consoleLogger, runCli } from '../cli.ts';
import { ADMIN_TOKEN_ENV } from '../config/configuration.ts';
import { isLoopbackAddress } from '../core/address-guard.ts';
import { ENCRYPTION_KEY_ENV } from '../core/credential-cipher.ts';
import { errorMessage } from '../core/errors.ts';
import type { Logger } from '../core/logger.ts';
import { adminRootPath, publicBasePath } from '../core/opaque-id.ts';
import type {
  Capabilities,
  Classification,
  CredentialFlow,
  ErrorDisposition,
  FetchResult,
  ItemAvailability,
  NormalizedItem,
  PollBounds,
  SiloExtension,
  SiloIdentity,
} from '../extension/interface.ts';
import { siloItemId } from '../extension/interface.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { EXAMPLE_EXTENSION_SETTINGS } from '../extensions/example-settings.ts';
import type { InteractionRecord, SourcePageRecord, TargetRecord } from '../repository/interface.ts';
import { startConfiguredService } from '../service/service.ts';
import type { ConfiguredService } from '../service/service.ts';

/**
 * The complete single-user journey on one machine, with no credentials and no
 * external network:
 *
 *   connect a fake silo account -> publish a fake interaction -> the running
 *   service polls and mints a source page -> the real Webmention transport
 *   delivers it to a local fake own site -> the loopback admin UI shows it.
 *
 * Only loopback is reachable: the fake own-site name resolves to 127.0.0.1 and
 * the service's address policy permits loopback addresses. Everything else is
 * the shipped service, transport, repository, scheduler, and admin surface.
 * `npm run demo` runs this and exits; `npm run demo -- --keep-open` leaves the
 * process running so the printed management link can be opened in a browser.
 */

export interface LocalDemoOptions {
  readonly stdout?: (text: string) => void;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
}

export interface ReceivedWebmention {
  readonly source: string;
  readonly target: string;
}

export interface LocalDemoResult {
  readonly configPath: string;
  readonly dataDir: string;
  readonly serviceUrl: string;
  readonly ownSiteUrl: string;
  readonly targetUrl: string;
  readonly accountId: string;
  readonly extensionId: string;
  readonly identity: string;
  readonly interactionId: string;
  readonly sourcePageUrl: string;
  readonly sourcePageHtml: string;
  readonly adminLink: string;
  readonly accountsPageHtml: string;
  readonly interactionPageHtml: string;
  readonly interactionResource: {
    readonly id: string;
    readonly targets: readonly {
      readonly targetUrl: string;
      readonly state: string;
    }[];
  };
  readonly target: TargetRecord;
  readonly received: readonly ReceivedWebmention[];
  readonly connectOutput: string;
  readonly linkOutput: string;
  readonly logEntries: readonly { readonly level: string; readonly message: string }[];
}

interface StartedLocalDemo {
  readonly configPath: string;
  readonly dataDir: string;
  readonly service: ConfiguredService;
  readonly extension: DemoExtension;
  readonly receiver: DemoReceiver;
  readonly ownSiteUrl: string;
  readonly targetUrl: string;
  runJourney(signal?: AbortSignal): Promise<LocalDemoResult>;
  stop(): Promise<void>;
}

interface DemoItem {
  readonly id: string;
  readonly classification: Classification;
  readonly normalized: NormalizedItem;
}

interface DemoExtension extends SiloExtension<DemoItem> {
  setItems(items: readonly DemoItem[]): void;
}

interface DemoReceiver {
  readonly origin: string;
  readonly received: ReceivedWebmention[];
  close(): Promise<void>;
}

const DEMO_ITEM_ID = 'demo-interaction-1';
const DEMO_TIMEOUT_MS = 12_000;

function demoExtension(): DemoExtension {
  let items: readonly DemoItem[] = [];
  const identity: SiloIdentity = {
    accountId: '@demo-owner@demo.example',
    displayName: 'Demo owner',
    profileUrl: 'https://demo.example/@demo-owner',
  };
  const credentialFlow: CredentialFlow = {
    kind: 'pasteToken',
    label: 'Demo access token',
    hint: 'Any text works here; this credential stays in the local demo.',
  };
  const capabilities: Capabilities = {
    canEnumerateReactions: false,
    canBackfillHistory: false,
    supportsSingleItemFetch: true,
  };
  const pollBounds: PollBounds = { minMs: 25, maxMs: 250 };
  return {
    id: 'demo-silo',
    displayName: 'Demo social application',
    credentialFlow,
    capabilities,
    pollBounds,
    setItems(next) {
      items = next;
    },
    async deriveIdentity() {
      return identity;
    },
    async fetchItems(): Promise<FetchResult<DemoItem>> {
      return {
        items: items.map((item) => ({ itemId: siloItemId(item.id), item })),
      };
    },
    async fetchItem(_ctx, _who, id): Promise<ItemAvailability<DemoItem>> {
      const found = items.find((item) => item.id === String(id));
      return found === undefined ? { kind: 'deleted' } : { kind: 'ok', item: found };
    },
    classify(item) {
      return item.classification;
    },
    normalize(item) {
      return item.normalized;
    },
    canonicalizeSiloUrl() {
      return null;
    },
    classifyError(): ErrorDisposition {
      return 'permanent';
    },
  };
}

async function startDemoReceiver(): Promise<DemoReceiver> {
  const received: ReceivedWebmention[] = [];
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if ((request.method ?? 'GET') === 'GET' && path === '/posts/demo') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        '<!doctype html><html><head><link rel="webmention" href="/webmention"></head>' +
          '<body><article class="h-entry"><h1>Demo post</h1></article></body></html>',
      );
      return;
    }
    if (request.method === 'POST' && path === '/webmention') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const source = form.get('source');
        const target = form.get('target');
        if (source === null || target === null) {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          response.end('source and target are required');
          return;
        }
        received.push({ source, target });
        response.writeHead(201, { location: '/mentions/1' });
        response.end();
      });
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    received,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface DemoLogCollector {
  readonly logger: Logger;
  readonly entries: { level: string; message: string }[];
}

function collectingLogger(sink?: Logger): DemoLogCollector {
  const entries: { level: string; message: string }[] = [];
  const record = (level: string) => (message: string, data?: unknown): void => {
    entries.push({ level, message });
    sink?.[level as 'debug' | 'info' | 'warn' | 'error'](message, data);
  };
  return {
    entries,
    logger: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
  };
}

async function anAvailableLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

/** Build and start the local demo without running its journey or waiting on a human. */
async function startLocalDemo(options: LocalDemoOptions = {}): Promise<StartedLocalDemo> {
  const say = (text: string): void => {
    options.stdout?.(`${text}\n`);
  };
  const directory = mkdtempSync(join(tmpdir(), 'luigi-demo-'));
  const dataDir = join(directory, 'data');
  const configPath = join(directory, 'luigi.config.json');
  const servicePort = await anAvailableLoopbackPort();
  const serviceUrl = `http://127.0.0.1:${servicePort}`;
  const adminToken = randomBytes(24).toString('hex');
  const encryptionKey = randomBytes(32).toString('hex');
  const env = { [ADMIN_TOKEN_ENV]: adminToken, [ENCRYPTION_KEY_ENV]: encryptionKey };
  const receiver = await startDemoReceiver();
  const receiverPort = new URL(receiver.origin).port;
  const ownSiteUrl = 'http://own.example';
  const targetUrl = `http://own.example:${receiverPort}/posts/demo`;
  const extension = demoExtension();
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const log = collectingLogger(options.logger);

  let service: ConfiguredService;
  try {
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          ownSites: ['own.example'],
          dataDir,
          listen: `127.0.0.1:${servicePort}`,
          publicUrl: serviceUrl,
          extensions: EXAMPLE_EXTENSION_SETTINGS,
        },
        null,
        2,
      )}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    service = await startConfiguredService({
      configPath,
      env,
      registry,
      logger: log.logger,
      isAddressAllowed: isLoopbackAddress,
      lookup: async (hostname) => (hostname === 'own.example' ? ['127.0.0.1'] : []),
      requestTimeoutMs: 2_000,
      random: () => 0.5,
      idleSleepMs: 20,
      deliveryIntervalMs: 20,
      discoveryIntervalMs: 60 * 60 * 1_000,
    });
  } catch (error) {
    await receiver.close();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  say(`demo workspace: ${directory}`);
  say(`demo own site: ${ownSiteUrl} (really ${receiver.origin}, mapped to loopback)`);
  say(`luigi listening on ${service.localUrl}`);

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      await service.stop();
      await receiver.close();
      rmSync(directory, { recursive: true, force: true });
    })();
    return stopped;
  };

  const runJourney = async (signal?: AbortSignal): Promise<LocalDemoResult> => {
    const effectiveSignal = signal ?? options.signal;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const captureOut = (text: string): void => {
      stdout.push(text);
      options.stdout?.(text);
    };
    const captureErr = (text: string): void => {
      stderr.push(text);
      options.stdout?.(text);
    };
    const connected = await runCli(['connect', extension.id, '--config', configPath], {
      cwd: directory,
      env,
      stdin: 'demo-token\n',
      stdout: captureOut,
      stderr: captureErr,
      signal: effectiveSignal,
    });
    if (connected !== 0) {
      throw new Error(`demo connect failed with exit ${connected}: ${stderr.join('').trim()}`);
    }
    const connectOutput = stdout.join('');

    say('publishing a fake like of the demo own-site post...');
    extension.setItems([
      {
        id: DEMO_ITEM_ID,
        classification: 'like-of',
        normalized: {
          authorIdentity: '@demo-visitor@demo.example',
          body: 'A demo visitor liked this post.',
          siloPermalink: 'https://demo.example/@demo-visitor/1',
          publishedAt: new Date(),
          links: [{ url: targetUrl, role: 'reply-to' }],
          isPublic: true,
        },
      },
    ]);

    const deadline = Date.now() + DEMO_TIMEOUT_MS;
    let interaction: InteractionRecord | undefined;
    let page: SourcePageRecord | undefined;
    let target: TargetRecord | undefined;
    for (;;) {
      if (effectiveSignal?.aborted === true) throw new Error('the local demo was interrupted');
      const accounts = await service.repository.listSiloAccounts();
      const account = accounts[0];
      if (account !== undefined) {
        interaction = (await service.repository.listInteractions(account.id)).find(
          (candidate) => candidate.siloItemId === DEMO_ITEM_ID,
        );
        if (interaction !== undefined) {
          page = await service.repository.findSourcePageByInteraction(interaction.id);
          if (page !== undefined) {
            target = (await service.repository.listTargets(page.id))[0];
          }
        }
      }
      if (target?.state === 'sent' && receiver.received.length > 0) break;
      if (Date.now() > deadline) {
        throw new Error(
          'the demo journey did not deliver within the time limit; logs:\n' +
            log.entries.map((entry) => `${entry.level}: ${entry.message}`).join('\n'),
        );
      }
      await delay(
        20,
        undefined,
        effectiveSignal === undefined ? undefined : { signal: effectiveSignal },
      );
    }
    if (interaction === undefined || page === undefined || target === undefined) {
      throw new Error('the demo delivered without recording its interaction, page, and target');
    }
    const accounts = await service.repository.listSiloAccounts();
    const account = accounts[0];
    if (account === undefined) throw new Error('the demo account disappeared');

    const sourcePageUrl = service.pipeline.sourceUrl(page.opaqueId);
    const sourceResponse = await fetch(sourcePageUrl);
    const sourcePageHtml = await sourceResponse.text();
    if (sourceResponse.status !== 200) {
      throw new Error(`the demo source page answered ${sourceResponse.status}, expected 200`);
    }
    if (!sourcePageHtml.includes(targetUrl)) {
      throw new Error('the demo source page does not link its delivered target');
    }
    if (
      !receiver.received.some(
        (mention) => mention.source === sourcePageUrl && mention.target === targetUrl,
      )
    ) {
      throw new Error('the demo receiver did not get the source and target pair');
    }
    say(`source page served at ${sourcePageUrl}`);
    say(
      `Webmention delivered to ${targetUrl} (${target.state}, HTTP ${target.statusCode ?? 'none'})`,
    );

    const linkStdout: string[] = [];
    const linkStderr: string[] = [];
    const linked = await runCli(['link', '--config', configPath], {
      cwd: directory,
      env,
      stdout: (text) => linkStdout.push(text),
      stderr: (text) => linkStderr.push(text),
    });
    if (linked !== 0) {
      throw new Error(`demo link failed with exit ${linked}: ${linkStderr.join('').trim()}`);
    }
    const linkOutput = linkStdout.join('');
    const adminLink = linkOutput.trim().split(/\r?\n/).at(-1) ?? '';
    if (adminLink === '') throw new Error('the demo link command printed no URL');

    const firstVisit = await fetch(adminLink, { redirect: 'manual' });
    const cookie = (firstVisit.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    if (firstVisit.status !== 302 || cookie === '') {
      throw new Error(
        `the demo management link did not set a browser cookie (HTTP ${firstVisit.status})`,
      );
    }
    const adminRoot = adminRootPath(publicBasePath(service.config.publicUrl));
    const accountsResponse = await fetch(`${service.localUrl}${adminRoot}`, {
      headers: { cookie },
    });
    const accountsPageHtml = await accountsResponse.text();
    const accountsApiResponse = await fetch(`${service.localUrl}${adminRoot}/api/silo-accounts`, {
      headers: { cookie },
    });
    const accountsApi = (await accountsApiResponse.json()) as {
      items: { identity: { accountId: string } }[];
    };
    if (
      accountsResponse.status !== 200 ||
      !accountsPageHtml.includes('data-accounts-root') ||
      !accountsPageHtml.includes('/client/accounts.js') ||
      accountsApiResponse.status !== 200 ||
      !accountsApi.items.some((entry) => entry.identity.accountId === account.identity.accountId)
    ) {
      throw new Error('the demo admin accounts shell or resource did not show the connected account');
    }
    const interactionPath = `${adminRoot}/interactions/${encodeURIComponent(interaction.id)}`;
    const interactionResponse = await fetch(`${service.localUrl}${interactionPath}`, {
      headers: { cookie },
    });
    const interactionPageHtml = await interactionResponse.text();
    const interactionResourceResponse = await fetch(
      `${service.localUrl}${adminRoot}/api/interactions/${encodeURIComponent(interaction.id)}`,
      { headers: { cookie } },
    );
    const interactionResource =
      (await interactionResourceResponse.json()) as LocalDemoResult['interactionResource'];
    const delivered = interactionResource.targets.find(
      (entry) => entry.targetUrl === targetUrl && entry.state === 'sent',
    );
    if (
      interactionResponse.status !== 200 ||
      !interactionPageHtml.includes('data-interaction-detail-root') ||
      interactionResourceResponse.status !== 200 ||
      delivered === undefined
    ) {
      throw new Error('the demo admin interaction page did not show the delivered target');
    }
    say(`management link: ${adminLink}`);
    say(`interaction view: ${service.localUrl}${interactionPath}`);
    say('the loopback UI shows the account and the target as sent.');

    return {
      configPath,
      dataDir,
      serviceUrl: service.localUrl,
      ownSiteUrl,
      targetUrl,
      accountId: account.id,
      extensionId: extension.id,
      identity: account.identity.accountId,
      interactionId: interaction.id,
      sourcePageUrl,
      sourcePageHtml,
      adminLink,
      accountsPageHtml,
      interactionPageHtml,
      interactionResource,
      target,
      received: [...receiver.received],
      connectOutput,
      linkOutput,
      logEntries: log.entries,
    };
  };

  return {
    configPath,
    dataDir,
    service,
    extension,
    receiver,
    ownSiteUrl,
    targetUrl,
    runJourney,
    stop,
  };
}

/** Run the whole local journey and stop everything before returning. */
export async function runLocalDemo(options: LocalDemoOptions = {}): Promise<LocalDemoResult> {
  const demo = await startLocalDemo(options);
  try {
    return await demo.runJourney(options.signal);
  } finally {
    await demo.stop();
  }
}

async function waitForStop(): Promise<void> {
  await new Promise<void>((resolve) => {
    const stop = (): void => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const keepOpen = process.argv.includes('--keep-open');
  const usage = process.argv.includes('--help') || process.argv.includes('-h');
  if (usage) {
    process.stdout.write(
      'usage: npm run demo [-- --keep-open]\n' +
        'Runs the complete local fake-silo Webmention journey and exits.\n' +
        'With --keep-open, leaves the loopback service running for the printed management link.\n',
    );
  } else {
    const stdout = (text: string): void => void process.stdout.write(text);
    const logger = consoleLogger((text) => void process.stderr.write(text));
    let demo: StartedLocalDemo | undefined;
    try {
      demo = await startLocalDemo({ stdout, logger });
      await demo.runJourney();
      if (keepOpen) {
        stdout(
          '\nDemo is still running. Open the management link in a browser to inspect it,\n' +
            'then press Ctrl+C to stop it and remove the temporary demo workspace.\n',
        );
        await waitForStop();
      }
    } catch (error) {
      process.stderr.write(`demo failed: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    } finally {
      await demo?.stop();
    }
  }
}
