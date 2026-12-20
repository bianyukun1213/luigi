import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '../cli.ts';
import { parseConfiguration } from '../config/configuration.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { adminEnvironment, item, link, testCredentialCipher } from '../fixtures/harness.ts';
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

test('a publicUrl subdirectory prefixes delivered source URLs, served pages, management link, and admin views', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-subdirectory-'));
  const settings = {
    ownSites: ['own.example'],
    publicUrl: 'https://public.example/luigi/',
    dataDir: join(directory, 'data'),
    listen: '127.0.0.1:0',
    extensions: REQUIRED_EXTENSIONS,
  };
  const config = parseConfiguration(
    JSON.stringify(settings),
    { env: adminEnvironment('subdirectory-token') },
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
          // A fallback live page names its own prefixed public URL.
          siloPermalink: '',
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
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({ ...settings, listen: `127.0.0.1:${service.address.port}` }),
    'utf8',
  );
  const prefixed = await fetch(`${base}/luigi/i/${page.opaqueId}`);
  assert.equal(prefixed.status, 200);
  const html = await prefixed.text();
  assert.ok(html.includes(sourceUrl), 'the served page advertises its prefixed public URL');

  const stripped = await fetch(`${base}/i/${page.opaqueId}`);
  assert.equal(stripped.status, 200, 'a prefix-stripping proxy also reaches the page');
  assert.equal(await stripped.text(), html);

  assert.equal((await fetch(`${base}/admin`)).status, 404, 'admin has no unprefixed alias');
  assert.equal((await fetch(`${base}/luigi/admin`)).status, 401);
  assert.equal((await fetch(`${base}/luigi/i/not-a-page`)).status, 404);

  let linkedOutput = '';
  const linked = await runCli(['link', '--config', clientConfigPath], {
    cwd: directory,
    env: adminEnvironment('subdirectory-token'),
    stdout: (text) => (linkedOutput += text),
    stderr: () => {},
  });
  assert.equal(linked, 0);
  assert.equal(
    linkedOutput.trim(),
    `${base}/luigi/admin?token=${encodeURIComponent('subdirectory-token')}`,
  );

  const browserEntry = await fetch(
    `${base}/luigi/admin?token=${encodeURIComponent('subdirectory-token')}`,
    { redirect: 'manual' },
  );
  assert.equal(browserEntry.status, 302);
  assert.equal(browserEntry.headers.get('location'), '/luigi/admin');
  const setCookie = browserEntry.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\/luigi\/admin(?:;|$)/i);
  const cookie = setCookie.split(';')[0] ?? '';

  const accountsPage = await fetch(`${base}/luigi/admin`, { headers: { cookie } });
  assert.equal(accountsPage.status, 200);
  const accountsHtml = await accountsPage.text();
  assert.ok(accountsHtml.includes('href="/luigi/admin/own-sites"'));
  assert.ok(accountsHtml.includes('href="/luigi/admin/interactions"'));
  assert.ok(accountsHtml.includes('href="/luigi/admin/mappings"'));
  assert.equal(accountsHtml.includes('href="/admin'), false, 'tab links keep the subdirectory prefix');
  const landingRoot = /<a\b([^>]*aria-current="page"[^>]*)>([^<]*)<\/a>/.exec(accountsHtml);
  assert.equal(landingRoot?.[2], 'Accounts', 'the landing page marks Accounts active');
  assert.match(landingRoot?.[1] ?? '', /href="\/luigi\/admin"/);

  const target = (await service.repository.listTargets(page.id))[0];
  assert.ok(target !== undefined);
  await service.repository.updateTarget({ ...target, state: 'failed' });
  const detail = await fetch(
    `${base}/luigi/admin/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie } },
  );
  assert.equal(detail.status, 200);
  const detailHtml = await detail.text();
  assert.ok(detailHtml.includes(sourceUrl), 'the admin view shows the public subdirectory URL');
  assert.ok(detailHtml.includes(`href="/i/${page.opaqueId}"`));
  assert.ok(detailHtml.includes('href="/luigi/admin/interactions"'));
  assert.ok(detailHtml.includes('href="/luigi/admin/mappings"'));
  assert.ok(detailHtml.includes('href="/luigi/admin/own-sites"'));
  assert.equal(detailHtml.includes('href="/admin'), false, 'admin links keep the prefix');
  const detailRoot = /<a\b([^>]*aria-current="page"[^>]*)>([^<]*)<\/a>/.exec(detailHtml);
  assert.equal(detailRoot?.[2], 'Interactions', 'the detail page keeps Interactions active');
  assert.match(detailRoot?.[1] ?? '', /href="\/luigi\/admin\/interactions"/);
  assert.ok(
    detailHtml.includes(
      `action="/luigi/admin/targets/${encodeURIComponent(target.id)}/resend"`,
    ),
  );
  const allInteractions = await fetch(`${base}/luigi/admin/interactions?scope=all`, {
    headers: { cookie },
  });
  assert.equal(allInteractions.status, 200);
  const allInteractionsHtml = await allInteractions.text();
  assert.ok(allInteractionsHtml.includes('href="/luigi/admin/interactions?scope=all"'));
  assert.ok(allInteractionsHtml.includes('href="/luigi/admin/interactions"'));
  assert.equal(
    allInteractionsHtml.includes('href="/admin/interactions'),
    false,
    'scope links keep the subdirectory prefix',
  );

  const resend = await fetch(
    `${base}/luigi/admin/targets/${encodeURIComponent(target.id)}/resend`,
    { method: 'POST', headers: { cookie }, redirect: 'manual' },
  );
  assert.equal(resend.status, 303);
  assert.equal(
    resend.headers.get('location'),
    `/luigi/admin/interactions/${encodeURIComponent(interaction.id)}`,
  );
});
