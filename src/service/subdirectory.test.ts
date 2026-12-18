import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link, testCredentialCipher } from '../fixtures/harness.ts';
import { CollectingLogger, ScriptedTransport, stubFetch } from '../fixtures/test-doubles.ts';
import { startService } from './service.ts';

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

test('a publicUrl subdirectory prefixes delivered source URLs, served pages, and admin links', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-subdirectory-'));
  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example/luigi/',
      dataDir: join(directory, 'data'),
      listen: '127.0.0.1:0',
      adminToken: 'subdirectory-token',
    }),
  );
  const registry = new ExtensionRegistry();
  registry.register(
    fakeExtension({
      id: 'fake',
      items: [
        item({
          id: 'like-1',
          classified: 'like-of',
          links: [link('https://own.example/post/1')],
        }),
      ],
    }),
  );
  const transport = new ScriptedTransport();
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry,
    transport,
    logger: new CollectingLogger(),
    fetch: stubFetch(),
    random: () => 0.5,
    idleSleepMs: 15,
    deliveryIntervalMs: 15,
    discoveryIntervalMs: 60 * 60 * 1_000,
  });
  t.after(async () => {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  await service.pipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' });

  await waitFor(async () => {
    const account = (await service.repository.listSiloAccounts())[0];
    if (account === undefined) return false;
    const interaction = (await service.repository.listInteractions(account.id)).find(
      (entry) => entry.siloItemId === 'like-1',
    );
    if (interaction === undefined) return false;
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    if (page === undefined) return false;
    const target = (await service.repository.listTargets(page.id))[0];
    return target?.state === 'sent' && transport.requests.length === 1;
  }, 'the delivery with a subdirectory source URL');

  const account = (await service.repository.listSiloAccounts())[0];
  assert.ok(account !== undefined);
  const interaction = (await service.repository.listInteractions(account.id)).find(
    (entry) => entry.siloItemId === 'like-1',
  );
  assert.ok(interaction !== undefined);
  const page = await service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const sourceUrl = `https://public.example/luigi/i/${page.opaqueId}`;
  assert.equal(service.pipeline.sourceUrl(page.opaqueId), sourceUrl);
  assert.equal(transport.requests[0]?.source, sourceUrl);

  const base = `http://127.0.0.1:${service.address.port}`;
  const prefixed = await fetch(`${base}/luigi/i/${page.opaqueId}`);
  assert.equal(prefixed.status, 200);
  const html = await prefixed.text();
  assert.ok(html.includes(sourceUrl), 'the served page advertises its prefixed public URL');

  const stripped = await fetch(`${base}/i/${page.opaqueId}`);
  assert.equal(stripped.status, 200, 'a prefix-stripping proxy also reaches the page');
  assert.equal(await stripped.text(), html);

  assert.equal((await fetch(`${base}/admin`)).status, 401);
  assert.equal((await fetch(`${base}/luigi/admin`)).status, 404);
  assert.equal((await fetch(`${base}/luigi/i/not-a-page`)).status, 404);

  const detail = await fetch(`${base}/admin/interactions/${encodeURIComponent(interaction.id)}`, {
    headers: { authorization: 'subdirectory-token' },
  });
  assert.equal(detail.status, 200);
  const detailHtml = await detail.text();
  assert.ok(detailHtml.includes(sourceUrl), 'the admin view shows the public subdirectory URL');
  assert.ok(detailHtml.includes(`href="/i/${page.opaqueId}"`));
});
