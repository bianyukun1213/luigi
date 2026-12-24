import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '../../src/cli.ts';
import { parseConfiguration } from '../../src/config/configuration.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { PACKAGE_VERSION } from '../support/fixtures/package-version.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { adminEnvironment, item, link, testCredentialCipher } from '../support/harness/harness.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsWithClass,
  textOf,
} from '../support/assertions/html-dom.ts';
import { CollectingLogger, ScriptedTransport, stubFetch } from '../support/doubles/test-doubles.ts';
import { startService } from '../../src/service/service.ts';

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
    await removeScratchDirectory(directory);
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
  const unprefixedAdminLinks = (html: string): string[] =>
    elementsOf(html).flatMap((element) => {
      const href = attributeOf(element, 'href');
      return href !== undefined && href.startsWith('/admin') ? [href] : [];
    });
  const navOf = (html: string) => {
    const nav = elementsOf(html).find(
      (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
    );
    assert.ok(nav !== undefined, 'the shared administration navigation is present');
    return descendantElements(nav)
      .filter((element) => element.tagName === 'a')
      .map((element) => ({
        label: textOf(element).trim(),
        href: attributeOf(element, 'href'),
        current: attributeOf(element, 'aria-current') === 'page',
      }));
  };
  assert.deepEqual(navOf(accountsHtml), [
    { label: 'Accounts', href: '/luigi/admin', current: true },
    { label: 'Interactions', href: '/luigi/admin/interactions', current: false },
    { label: 'Authors', href: '/luigi/admin/authors', current: false },
    { label: 'Blocklist', href: '/luigi/admin/blocklist', current: false },
    { label: 'Mappings', href: '/luigi/admin/mappings', current: false },
    { label: 'Tasks', href: '/luigi/admin/tasks', current: false },
    { label: 'Own sites', href: '/luigi/admin/own-sites', current: false },
  ]);
  assert.deepEqual(unprefixedAdminLinks(accountsHtml), [], 'tab links keep the subdirectory prefix');

  const ownSitesPage = await fetch(`${base}/luigi/admin/own-sites`, { headers: { cookie } });
  assert.equal(ownSitesPage.status, 200);
  const ownSitesHtml = await ownSitesPage.text();
  assert.equal(elementsWithClass(ownSitesHtml, 'own-sites').length, 0, 'no server-rendered domains');
  assert.equal(ownSitesHtml.includes('own.example'), false, 'the shell carries no configured domain');
  assert.match(ownSitesHtml, /<script type="module" src="\/luigi\/admin\/client\/own-sites\.js"><\/script>/);
  assert.deepEqual(unprefixedAdminLinks(ownSitesHtml), [], 'own-sites asset links keep the prefix');
  assert.equal(navOf(ownSitesHtml).find((link) => link.current)?.href, '/luigi/admin/own-sites');
  const ownSitesApi = await fetch(`${base}/luigi/admin/api/own-sites`, { headers: { cookie } });
  assert.equal(ownSitesApi.status, 200);
  assert.deepEqual(await ownSitesApi.json(), { items: [{ domain: 'own.example' }] });
  assert.equal((await fetch(`${base}/admin/api/own-sites`, { headers: { cookie } })).status, 404);

  const ownSitesModule = await fetch(`${base}/luigi/admin/client/own-sites.js`, {
    headers: { cookie },
  });
  assert.equal(ownSitesModule.status, 200);
  assert.match(ownSitesModule.headers.get('content-type') ?? '', /^text\/javascript/);
  assert.match(await ownSitesModule.text(), /fetchAdminJson/);
  assert.equal((await fetch(`${base}/luigi/admin/client/own-sites.js`)).status, 401);
  assert.equal(
    (await fetch(`${base}/admin/client/own-sites.js`, { headers: { cookie } })).status,
    404,
    'the module route keeps the configured prefix',
  );

  await service.repository.upsertSyndicationMapping({
    siloCopyUrl: 'https://fake.example/@alice/prefix-copy',
    ownSiteUrl: 'https://own.example/prefix-post',
    manual: true,
  });
  const mappingsPage = await fetch(`${base}/luigi/admin/mappings`, { headers: { cookie } });
  assert.equal(mappingsPage.status, 200);
  const mappingsHtml = await mappingsPage.text();
  assert.equal(navOf(mappingsHtml).find((link) => link.current)?.href, '/luigi/admin/mappings');
  assert.deepEqual(unprefixedAdminLinks(mappingsHtml), [], 'mapping links keep the prefix');
  assert.match(mappingsHtml, /data-mappings-root/);
  assert.match(mappingsHtml, /<script type="module" src="\/luigi\/admin\/client\/mappings\.js"><\/script>/);
  assert.equal(mappingsHtml.includes('data-mapping-id'), false, 'the shell carries no mapping rows');
  assert.equal(mappingsHtml.includes('own.example/prefix-post'), false, 'the shell carries no mapping data');

  const prefixedMappingList = await fetch(`${base}/luigi/admin/api/syndication-mappings`, {
    headers: { cookie },
  });
  assert.equal(prefixedMappingList.status, 200);
  const prefixedMappingBody = (await prefixedMappingList.json()) as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
    lastDiscoveryAt: string | null;
  };
  assert.equal(prefixedMappingBody.items.length, 1);
  assert.equal(prefixedMappingBody.activeCount, 1);
  assert.equal(prefixedMappingBody.items[0]?.['active'], true);
  assert.equal(prefixedMappingBody.items[0]?.['siloCopyUrl'], 'https://fake.example/@alice/prefix-copy');
  assert.equal(prefixedMappingBody.items[0]?.['ownSiteUrl'], 'https://own.example/prefix-post');

  const prefixedMappingImport = await fetch(`${base}/luigi/admin/api/syndication-mappings/imports`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      mappings: [
        {
          siloCopyUrl: 'https://fake.example/@alice/prefix-import',
          ownSiteUrl: 'https://own.example/prefix-post',
        },
      ],
    }),
  });
  assert.equal(prefixedMappingImport.status, 200);
  assert.equal(((await prefixedMappingImport.json()) as { imported: number }).imported, 1);
  assert.equal((await service.repository.listSyndicationMappings()).length, 2);
  assert.equal((await fetch(`${base}/admin/mappings`, { headers: { cookie } })).status, 404);
  assert.equal((await fetch(`${base}/admin/api/mappings`, { headers: { cookie } })).status, 404);
  assert.equal(
    (await fetch(`${base}/admin/api/syndication-mappings`, { headers: { cookie } })).status,
    404,
  );

  const prefixedHealth = await fetch(`${base}/luigi/admin/api/health`, { headers: { cookie } });
  assert.equal(prefixedHealth.status, 200);
  assert.deepEqual(await prefixedHealth.json(), {
    status: 'ok',
    version: PACKAGE_VERSION,
  });
  const unprefixedHealth = await fetch(`${base}/admin/api/health`, { headers: { cookie } });
  assert.equal(unprefixedHealth.status, 404, 'the JSON routes keep the configured prefix');

  const target = (await service.repository.listTargets(page.id))[0];
  assert.ok(target !== undefined);
  await service.repository.updateTarget({ ...target, state: 'failed' });
  const detail = await fetch(
    `${base}/luigi/admin/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie } },
  );
  assert.equal(detail.status, 200);
  const detailHtml = await detail.text();
  assert.match(detailHtml, /data-interaction-detail-root/);
  assert.match(detailHtml, /<script type="module" src="\/luigi\/admin\/client\/interactions\.js"><\/script>/);
  assert.match(detailHtml, /data-admin-root="\/luigi\/admin"/);
  assert.ok(detailHtml.includes('href="/luigi/admin/interactions"'));
  assert.ok(detailHtml.includes('href="/luigi/admin/mappings"'));
  assert.ok(detailHtml.includes('href="/luigi/admin/own-sites"'));
  assert.equal(detailHtml.includes('href="/admin'), false, 'admin links keep the prefix');
  const detailRoot = /<a\b([^>]*aria-current="page"[^>]*)>([^<]*)<\/a>/.exec(detailHtml);
  assert.equal(detailRoot?.[2], 'Interactions', 'the detail page keeps Interactions active');
  assert.match(detailRoot?.[1] ?? '', /href="\/luigi\/admin\/interactions"/);
  assert.equal(detailHtml.includes('data-target-id='), false, 'the detail shell bakes no target data');

  const detailResource = await fetch(
    `${base}/luigi/admin/api/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie } },
  );
  assert.equal(detailResource.status, 200);
  const detailBody = (await detailResource.json()) as {
    readonly sourcePage: { readonly localPath: string; readonly publicUrl: string | null } | null;
    readonly targets: readonly { readonly id: string; readonly resendable: boolean }[];
  };
  assert.equal(detailBody.sourcePage?.publicUrl, sourceUrl, 'the detail resource embeds the public subdirectory URL');
  assert.equal(detailBody.sourcePage?.localPath, `/i/${page.opaqueId}`);
  assert.equal(detailBody.targets[0]?.id, target.id);
  assert.equal(detailBody.targets[0]?.resendable, true);

  const allInteractions = await fetch(`${base}/luigi/admin/interactions?scope=all`, {
    headers: { cookie },
  });
  assert.equal(allInteractions.status, 200);
  const allInteractionsHtml = await allInteractions.text();
  assert.match(allInteractionsHtml, /data-interactions-root/);
  assert.match(allInteractionsHtml, /<script type="module" src="\/luigi\/admin\/client\/interactions\.js"><\/script>/);
  assert.equal(allInteractionsHtml.includes('href="/admin/'), false, 'shell links keep the subdirectory prefix');
  assert.equal(
    allInteractionsHtml.includes('data-interaction-id='),
    false,
    'the list shell bakes no interaction rows',
  );
  const allResource = await fetch(`${base}/luigi/admin/api/interactions?scope=all`, {
    headers: { cookie },
  });
  assert.equal(allResource.status, 200);
  const allBody = (await allResource.json()) as {
    readonly scope: string;
    readonly items: readonly { readonly id: string }[];
  };
  assert.equal(allBody.scope, 'all');
  assert.ok(allBody.items.some((entry) => entry.id === interaction.id));
  assert.equal(
    (await fetch(`${base}/admin/api/interactions`, { headers: { cookie } })).status,
    404,
    'the interaction JSON API keeps the configured prefix',
  );
  const interactionModule = await fetch(`${base}/luigi/admin/client/interactions.js`, {
    headers: { cookie },
  });
  assert.equal(interactionModule.status, 200);
  assert.match(interactionModule.headers.get('content-type') ?? '', /^text\/javascript/);
  assert.equal(
    (await fetch(`${base}/admin/client/interactions.js`, { headers: { cookie } })).status,
    404,
    'the interaction module keeps the configured prefix',
  );

  const resend = await fetch(
    `${base}/luigi/admin/api/targets/${encodeURIComponent(target.id)}/resends`,
    { method: 'POST', headers: { cookie } },
  );
  assert.equal(resend.status, 200);
  const resent = (await resend.json()) as { readonly id: string; readonly state: string };
  assert.equal(resent.id, target.id);
  assert.equal(resent.state, 'sent');
  assert.equal(
    (await fetch(`${base}/admin/api/targets/${encodeURIComponent(target.id)}/resends`, {
      method: 'POST',
      headers: { cookie },
    })).status,
    404,
    'the resend subresource keeps the configured prefix',
  );
});
