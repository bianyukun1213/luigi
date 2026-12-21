import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import { CREDENTIAL_REENTRY_REASON } from '../core/credential-cipher.ts';
import { SiloError } from '../extension/interface.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import { adminEnvironment, item, link, testCredentialCipher, walkthrough } from '../fixtures/harness.ts';
import type { Walkthrough } from '../fixtures/harness.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  elementsWithClass,
  hasClass,
  textOf,
} from '../fixtures/html-dom.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import { PollScheduler } from '../scheduling/poll-scheduler.ts';
import { startService } from '../service/service.ts';
import { ADMIN_COOKIE_NAME, AdminSurface } from './admin.ts';
import { LuigiHttpServer } from './http-server.ts';

/**
 * Ticket 05 and ticket 43: the administration views, their shared shell and
 * the Own sites page as a client of the admin JSON API.
 *
 * Every assertion is what a browser sees on the loopback listener: the
 * management link's cookie and redirect, the 401s, the rendered account rows,
 * the own-sites shell and its JSON collection.
 */

const ADMIN_TOKEN = 'management-secret';
const OWN_SITES = ['own.example', 'second.example'];

interface AdminFixture {
  readonly w: Walkthrough;
  readonly base: string;
  readonly page: { readonly opaqueId: string };
}

async function adminFixture(
  t: TestContext,
  options: { readonly items?: readonly ReturnType<typeof item>[] } = {},
): Promise<AdminFixture> {
  const w = await walkthrough({
    ownSites: OWN_SITES,
    items: options.items ?? [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link('https://own.example/post/1')],
      }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  let localBaseUrl = '';
  const admin = new AdminSurface({
    pipeline: w.pipeline,
    repository: w.repo,
    registry: w.registry,
    token: ADMIN_TOKEN,
    localBaseUrl: () => localBaseUrl,
    ownSites: OWN_SITES,
  });
  const server = new LuigiHttpServer({
    pipeline: w.pipeline,
    host: '127.0.0.1',
    port: 0,
    admin,
  });
  t.after(() => server.close());
  const bound = await server.start();
  localBaseUrl = `http://127.0.0.1:${bound.port}`;
  return { w, base: localBaseUrl, page };
}

/** Make the one browser entry visit and return the cookie pair it set. */
async function enterAdmin(base: string): Promise<string> {
  const response = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(response.status, 302);
  const cookie = response.headers.get('set-cookie') ?? '';
  return cookie.split(';')[0] ?? '';
}

async function viewHtml(base: string, path: string, cookie: string): Promise<string> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(response.status, 200, `${path} is served with the cookie`);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  return response.text();
}

async function viewJson(base: string, path: string, cookie: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(response.status, 200, `${path} is served with the cookie`);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  return (await response.json()) as Record<string, unknown>;
}

interface TabLink {
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
  readonly visuallyActive: boolean;
}

function tabLinks(html: string): TabLink[] {
  const nav = elementsOf(html).find(
    (element) => element.tagName === 'nav' && attributeOf(element, 'aria-label') === 'Admin views',
  );
  assert.ok(nav !== undefined, 'the shared admin tab header is present');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => ({
      label: textOf(element).replace(/\s+/g, ' ').trim(),
      href: attributeOf(element, 'href') ?? '',
      current: attributeOf(element, 'aria-current') === 'page',
      visuallyActive: hasClass(element, 'active'),
    }));
}

/** Assert the shared tab header's order, links, and the one active tab. */
function assertTabHeader(html: string, activeLabel: string, root = '/admin'): void {
  const links = tabLinks(html);
  assert.deepEqual(
    links.map((link) => link.label),
    ['Accounts', 'Interactions', 'Authors', 'Blocklist', 'Mappings', 'Tasks', 'Own sites'],
    'the tabs render in the agreed order',
  );
  assert.deepEqual(
    links.map((link) => link.href),
    [
      root,
      `${root}/interactions`,
      `${root}/authors`,
      `${root}/blocklist`,
      `${root}/mappings`,
      `${root}/tasks`,
      `${root}/own-sites`,
    ],
  );
  for (const link of links) {
    const active = link.label === activeLabel;
    assert.equal(link.current, active, `${link.label}: aria-current="page" only on the active tab`);
    assert.equal(link.visuallyActive, active, `${link.label}: visual active state on the active tab`);
  }
}

test('the shared tab header renders Accounts, Interactions, Authors, Blocklist, Mappings, Tasks, Own sites in order with Accounts active on the landing page', async (t) => {
  const { base } = await adminFixture(t);
  const cookie = await enterAdmin(base);

  const html = await viewHtml(base, '/admin', cookie);
  assertTabHeader(html, 'Accounts');
});

test('the landing page is the Accounts tab and carries no interaction, examined, or mapping content', async (t) => {
  const { w, base } = await adminFixture(t, {
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link('https://own.example/post/1')],
      }),
      item({
        id: 'private-1',
        classified: 'like-of',
        isPublic: false,
        links: [link('https://own.example/post/secret')],
      }),
    ],
  });
  const cookie = await enterAdmin(base);
  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  await w.repo.upsertSyndicationMapping({
    siloCopyUrl: 'https://fake.example/@bob/1',
    ownSiteUrl: 'https://own.example/post/1',
    manual: true,
  });
  const discoveryAt = new Date('2026-02-03T04:05:06.000Z');
  await w.repo.recordDiscoveryRun(discoveryAt);

  const landing = await viewHtml(base, '/admin', cookie);
  assert.deepEqual(
    elementsOfTag(landing, 'h1').map((element) => textOf(element)),
    ['Silo accounts'],
  );
  assert.ok(
    elementsOf(landing).some((element) => attributeOf(element, 'data-accounts-root') !== undefined),
    'the data-free Accounts client mount is rendered',
  );
  assert.ok(landing.includes('/admin/client/accounts.js'), 'the Accounts client module is named');
  assert.equal(
    landing.includes('@alice@fake.example'),
    false,
    'the Accounts shell carries no server-rendered account data',
  );
  const accountList = await fetch(`${base}/admin/api/silo-accounts`, { headers: { cookie } });
  assert.equal(accountList.status, 200);
  const accountItems = (await accountList.json()) as {
    items: { identity: { accountId: string } }[];
  };
  assert.ok(
    accountItems.items.some((item) => item.identity.accountId === '@alice@fake.example'),
    'the accounts resource serves the connected identity',
  );
  assert.equal(landing.includes('data-interaction-id'), false, 'no interaction rows on the landing page');
  assert.equal(
    landing.includes(`/admin/interactions/${interaction.id}`),
    false,
    'the landing page links to no interaction detail',
  );
  assert.equal(landing.includes('like-1'), false, 'no interaction silo item id on the landing page');
  assert.equal(landing.includes('Examined without a Webmention'), false, 'no examined window');
  assert.equal(landing.includes('private-1'), false, 'no examined item on the landing page');
  assert.equal(landing.includes('mappings-summary'), false, 'no mappings summary');
  assert.equal(landing.includes('Last discovery run'), false, 'no discovery time on the landing page');
  assert.equal(landing.includes(discoveryAt.toISOString()), false, 'no discovery timestamp');
  assert.equal(landing.includes('class="mappings"'), false, 'no mapping rows');
});

test('Interactions keeps the interaction list and examined window, and Mappings is a shell backed by its JSON collection', async (t) => {
  const { w, base } = await adminFixture(t, {
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link('https://own.example/post/1')],
      }),
      item({
        id: 'private-1',
        classified: 'like-of',
        isPublic: false,
        links: [link('https://own.example/post/secret')],
      }),
    ],
  });
  const cookie = await enterAdmin(base);
  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const storedMapping = await w.repo.upsertSyndicationMapping({
    siloCopyUrl: 'https://fake.example/@bob/1',
    ownSiteUrl: 'https://own.example/post/1',
    manual: true,
  });
  await w.repo.upsertSyndicationMapping({
    siloCopyUrl: 'https://fake.example/@bob/inactive',
    ownSiteUrl: 'https://own.example/post/inactive',
    discovered: true,
  });
  await w.repo.syncDiscoveredSyndicationMappings('https://own.example/post/inactive', []);
  const discoveryAt = new Date('2026-02-03T04:05:06.000Z');
  await w.repo.recordDiscoveryRun(discoveryAt);

  const interactions = await viewHtml(base, '/admin/interactions', cookie);
  assert.match(interactions, /data-interactions-root/, 'the interaction page is a client shell');
  assert.match(interactions, /src="\/admin\/client\/interactions\.js"/);
  assert.equal(interactions.includes('data-interaction-id'), false, 'the shell bakes no rows');
  assert.equal(interactions.includes('private-1'), false, 'the shell bakes no examined data');
  assert.equal(interactions.includes('mappings-summary'), false, 'no mappings summary on Interactions');
  assert.equal(interactions.includes('Last discovery run'), false);

  const list = await viewJson(base, '/admin/api/interactions?scope=all', cookie);
  const items = list['items'] as readonly { readonly id: string }[];
  assert.ok(Array.isArray(items));
  assert.ok(
    items.some((row) => row.id === interaction.id),
    'the all-scope collection includes the interaction',
  );
  const defaultList = await viewJson(base, '/admin/api/interactions', cookie);
  assert.ok(
    (defaultList['items'] as readonly { readonly id: string }[]).some((row) => row.id === interaction.id),
    'the default collection includes the target-bearing interaction',
  );
  const examined = await viewJson(base, '/admin/api/examined-interactions', cookie);
  const examinedItems = examined['items'] as readonly { readonly siloItemId: string; readonly reason: string }[];
  assert.ok(
    examinedItems.some(
      (row) => row.siloItemId === 'private-1' && row.reason === 'not public on the silo',
    ),
    'the examined collection keeps the refused observation',
  );

  const detailShell = await viewHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  assert.match(detailShell, /data-interaction-detail-root/, 'the detail page is a client shell');
  assert.match(detailShell, /src="\/admin\/client\/interactions\.js"/);
  assert.equal(detailShell.includes('like-1'), false, 'the detail shell bakes no interaction data');
  const detail = await viewJson(base, `/admin/api/interactions/${interaction.id}`, cookie);
  assert.equal(detail['id'], interaction.id);
  assert.equal(detail['type'], 'like-of');
  assert.equal(detail['siloItemId'], 'like-1');
  assert.equal(detail['siloPermalink'], 'https://fake.example/@bob/1');
  assert.ok(detail['sourcePage'] !== null && detail['sourcePage'] !== undefined);
  assert.ok(Array.isArray(detail['targets']));
  assert.equal('Silo URL' in detail, false);

  const mappings = await viewHtml(base, '/admin/mappings', cookie);
  assertTabHeader(mappings, 'Mappings');
  assert.match(mappings, /data-mappings-root/);
  assert.match(mappings, /<script type="module" src="\/admin\/client\/mappings\.js"><\/script>/);
  assert.equal(mappings.includes('data-mapping-id'), false, 'the shell carries no mapping rows');
  assert.equal(mappings.includes(storedMapping.ownSiteUrl), false, 'the shell carries no mapping data');
  assert.equal(mappings.includes(discoveryAt.toISOString()), false, 'the shell carries no discovery time');
  assert.equal(mappings.includes('mappings-summary'), false, 'the shell carries no summary');
  assert.equal(mappings.includes('data-interaction-id'), false, 'no interaction rows on Mappings');
  assert.equal(mappings.includes('Examined without a Webmention'), false, 'no examined window on Mappings');

  const mappingsApi = await fetch(`${base}/admin/api/syndication-mappings`, { headers: { cookie } });
  assert.equal(mappingsApi.status, 200);
  const collection = (await mappingsApi.json()) as {
    items: Array<Record<string, unknown>>;
    activeCount: number;
    lastDiscoveryAt: string | null;
  };
  assert.equal(collection.activeCount, 1);
  assert.equal(collection.lastDiscoveryAt, discoveryAt.toISOString());
  assert.equal(collection.items.length, 2);
  const manual = collection.items.find((item) => item['id'] === storedMapping.id);
  assert.deepEqual(manual, {
    id: storedMapping.id,
    siloCopyUrl: 'https://fake.example/@bob/1',
    ownSiteUrl: 'https://own.example/post/1',
    manual: true,
    discovered: false,
    active: true,
    createdAt: storedMapping.createdAt.toISOString(),
    updatedAt: storedMapping.updatedAt.toISOString(),
  });
  const inactive = collection.items.find(
    (item) => item['ownSiteUrl'] === 'https://own.example/post/inactive',
  );
  assert.ok(inactive !== undefined, 'the inactive mapping is listed');
  assert.equal(inactive['active'], false);
  assert.equal(inactive['manual'], false);
  assert.equal(inactive['discovered'], false);
  assert.equal(inactive['siloCopyUrl'], 'https://fake.example/@bob/inactive');
});

test('each view marks its own tab active and an interaction detail keeps Interactions active', async (t) => {
  const { base, w } = await adminFixture(t);
  const cookie = await enterAdmin(base);
  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);

  assertTabHeader(await viewHtml(base, '/admin/interactions', cookie), 'Interactions');
  assertTabHeader(await viewHtml(base, '/admin/interactions?scope=all', cookie), 'Interactions');
  assertTabHeader(
    await viewHtml(base, `/admin/interactions/${encodeURIComponent(interaction.id)}`, cookie),
    'Interactions',
  );
  assertTabHeader(await viewHtml(base, '/admin/blocklist', cookie), 'Blocklist');
  assertTabHeader(await viewHtml(base, '/admin/mappings', cookie), 'Mappings');
  assertTabHeader(await viewHtml(base, '/admin/tasks', cookie), 'Tasks');
  assertTabHeader(await viewHtml(base, '/admin/own-sites', cookie), 'Own sites');
  assertTabHeader(await viewHtml(base, '/admin/authors', cookie), 'Authors');
});

test('the management link sets an HttpOnly SameSite=Strict cookie, redirects token-free, and the cookie alone opens the views', async (t) => {
  const { base, page, w } = await adminFixture(t);
  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const detailPath = `/admin/interactions/${encodeURIComponent(interaction.id)}`;

  const entry = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(entry.status, 302);
  const location = entry.headers.get('location') ?? '';
  assert.equal(location, '/admin');
  assert.equal(location.includes(ADMIN_TOKEN), false, 'the redirect address carries no token');
  const setCookie = entry.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookiePair = setCookie.split(';')[0] ?? '';
  assert.equal(cookiePair, `${ADMIN_COOKIE_NAME}=${encodeURIComponent(ADMIN_TOKEN)}`);

  const pageWithCookie = await fetch(`${base}/admin`, { headers: { cookie: cookiePair } });
  assert.equal(pageWithCookie.status, 200);
  assert.match(pageWithCookie.headers.get('content-type') ?? '', /^text\/html/);
  const html = await pageWithCookie.text();
  assert.ok(html.includes('data-accounts-root'), 'the Accounts client mount is rendered');
  const renderedAccounts = await fetch(`${base}/admin/api/silo-accounts`, {
    headers: { cookie: cookiePair },
  });
  assert.equal(renderedAccounts.status, 200);
  const renderedAccountItems = (await renderedAccounts.json()) as {
    items: { identity: { accountId: string } }[];
  };
  assert.ok(
    renderedAccountItems.items.some((item) => item.identity.accountId === '@alice@fake.example'),
    'the account identity comes from the JSON resource',
  );

  const ownSitesWithCookie = await fetch(`${base}/admin/own-sites`, {
    headers: { cookie: cookiePair },
  });
  assert.equal(ownSitesWithCookie.status, 200);

  const guarded = [
    '/admin',
    '/admin/interactions',
    '/admin/authors',
    '/admin/mappings',
    '/admin/tasks',
    '/admin/own-sites',
    detailPath,
  ];
  for (const route of guarded) {
    const withCookie = await fetch(`${base}${route}`, { headers: { cookie: cookiePair } });
    assert.equal(withCookie.status, 200, `${route} is served with the cookie`);
    assert.equal((await fetch(`${base}${route}`)).status, 401, `${route} needs a credential`);
    assert.equal(
      (await fetch(`${base}${route}`, { headers: { cookie: `${ADMIN_COOKIE_NAME}=wrong` } })).status,
      401,
      `${route} refuses a wrong cookie`,
    );
    assert.equal(
      (await fetch(`${base}${route}?token=wrong`, { redirect: 'manual' })).status,
      401,
      `${route} refuses a wrong token`,
    );
  }

  // The public source page stays reachable with no token and no cookie.
  const source = await fetch(`${base}/i/${page.opaqueId}`);
  assert.equal(source.status, 200);
  assert.equal(source.headers.get('set-cookie'), null);
});

test('rendered admin pages contain no token and load only the shared inline script plus the migrated client modules', async (t) => {
  const { base, w } = await adminFixture(t);
  const cookie = await enterAdmin(base);
  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const readOnlyPages = [
    '/admin/own-sites',
    '/admin/mappings',
    '/admin/interactions',
    '/admin/interactions?scope=all',
    '/admin/tasks',
  ];
  const pages = [
    ...readOnlyPages,
    '/admin',
    `/admin/interactions/${encodeURIComponent(interaction.id)}`,
  ];
  const sharedScripts = new Set<string>();

  for (const path of pages) {
    const html = await viewHtml(base, path, cookie);
    assert.equal(
      elementsOfTag(html, 'html')[0]?.attrs.find((attr) => attr.name === 'lang')?.value,
      'en',
      `${path} is English HTML`,
    );
    const scripts = elementsOfTag(html, 'script');
    const inlineScripts = scripts.filter((element) => attributeOf(element, 'src') === undefined);
    const moduleScripts = scripts.filter((element) => attributeOf(element, 'src') !== undefined);
    assert.equal(inlineScripts.length, 1, `${path} carries the shared inline script`);
    const script = textOf(inlineScripts[0] as HtmlElement);
    assert.match(script, /Intl\.DateTimeFormat/, `${path} formats times in the browser`);
    assert.equal(script.includes(ADMIN_TOKEN), false, `${path} keeps the token out of the script`);
    sharedScripts.add(script);
    const expectedModule: string | undefined =
      path === '/admin/own-sites'
        ? '/admin/client/own-sites.js'
        : path === '/admin/mappings'
          ? '/admin/client/mappings.js'
          : path === '/admin/tasks'
            ? '/admin/client/tasks.js'
            : path === '/admin'
              ? '/admin/client/accounts.js'
              : path === '/admin/interactions' ||
                  path === '/admin/interactions?scope=all' ||
                  path === `/admin/interactions/${encodeURIComponent(interaction.id)}`
                ? '/admin/client/interactions.js'
                : undefined;
    if (expectedModule !== undefined) {
      assert.equal(moduleScripts.length, 1, `${path} loads its native client module`);
      assert.equal(attributeOf(moduleScripts[0] as HtmlElement, 'type'), 'module');
      assert.equal(attributeOf(moduleScripts[0] as HtmlElement, 'src'), expectedModule);
    } else {
      assert.equal(moduleScripts.length, 0, `${path} loads no external script`);
    }
    for (const scriptElement of scripts) {
      assert.equal(textOf(scriptElement).includes(ADMIN_TOKEN), false, `${path}: script token`);
    }
    assert.equal(html.includes(ADMIN_TOKEN), false, `${path} does not embed the token`);
    if (readOnlyPages.includes(path)) {
      for (const tag of ['form', 'input', 'button', 'textarea', 'select']) {
        assert.equal(
          elementsOfTag(html, tag).length,
          0,
          `${path} offers no edit control or mutating ${tag}`,
        );
      }
    }
    for (const attribute of html.matchAll(/\b(?:href|action)\s*=\s*"([^"]*)"/gi)) {
      const value = attribute[1] ?? '';
      assert.equal(value.includes(ADMIN_TOKEN), false, `${path}: ${value}`);
      let decoded = value;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        // A malformed escape cannot hide the token; the raw check above already ran.
      }
      assert.equal(decoded.includes(ADMIN_TOKEN), false, `${path}: ${value}`);
    }
  }
  assert.equal(sharedScripts.size, 1, 'every admin page serves the same shared script');

  const accountsHtml = await viewHtml(base, '/admin', cookie);
  assert.ok(
    elementsOf(accountsHtml).some(
      (element) => attributeOf(element, 'data-accounts-root') !== undefined,
    ),
    'the accounts page carries its client mount',
  );
  assert.equal(
    elementsOfTag(accountsHtml, 'form').length,
    0,
    'the accounts shell carries no server-rendered forms',
  );
});

test('the account list shows each account with extension, identity, last successful poll, last delivery, and current interval', async (t) => {
  const { base, w } = await adminFixture(t);
  const cookie = await enterAdmin(base);

  const latest = await w.repo.getSiloAccount(w.account.id);
  assert.ok(latest !== undefined);
  await w.repo.updateSiloAccount({ ...latest, pollIntervalMs: 300_000 });
  const interactions = await w.repo.listInteractions(w.account.id);
  const interaction = interactions[0];
  assert.ok(interaction !== undefined);
  const sourcePage = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(sourcePage !== undefined);
  const targets = await w.repo.listTargets(sourcePage.id);
  const target = targets[0];
  assert.ok(target !== undefined);
  await w.repo.updateTarget({
    ...target,
    state: 'sent',
    lastAttemptAt: new Date('2026-01-01T00:05:00.000Z'),
  });

  // A second account: every account gets its own row.
  await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@bob@fake.example', displayName: 'Bob' },
    credential: w.credentialCipher.encrypt('bob-credential'),
  });

  const response = await fetch(`${base}/admin/api/silo-accounts`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    items: {
      extensionId: string;
      identity: { accountId: string; displayName: string };
      lastPolledAt?: string;
      lastDeliveryAt?: string;
      lastDeliveryState?: string;
      pollIntervalMs?: number;
      connected: boolean;
    }[];
  };
  assert.equal(body.items.length, 2, 'every account has its own resource');
  const alice = body.items.find((item) => item.identity.accountId === '@alice@fake.example');
  assert.ok(alice !== undefined);
  assert.equal(alice.extensionId, 'fake');
  assert.equal(alice.identity.displayName, 'Alice');
  assert.equal(alice.connected, true);
  assert.equal(alice.lastPolledAt, '2026-01-01T00:00:00.000Z');
  assert.equal(alice.lastDeliveryAt, '2026-01-01T00:05:00.000Z');
  assert.equal(alice.lastDeliveryState, 'sent');
  assert.equal(alice.pollIntervalMs, 300_000);
  const bob = body.items.find((item) => item.identity.accountId === '@bob@fake.example');
  assert.ok(bob !== undefined);
  assert.equal(bob.identity.displayName, 'Bob');
});

test('a disconnected account and one that needs its credential entered again are shown with their reasons', async (t) => {
  const { base, w } = await adminFixture(t);
  const cookie = await enterAdmin(base);
  const before = await w.repo.getSiloAccount(w.account.id);
  assert.ok(before !== undefined);

  await w.pipeline.disconnectAccount(w.account.id);
  const accountsOf = async (): Promise<
    {
      id: string;
      connected: boolean;
      disabledAt?: string;
      disabledReason?: string;
      credentialError?: string;
    }[]
  > => {
    const response = await fetch(`${base}/admin/api/silo-accounts`, { headers: { cookie } });
    assert.equal(response.status, 200);
    return ((await response.json()) as {
      items: {
        id: string;
        connected: boolean;
        disabledAt?: string;
        disabledReason?: string;
        credentialError?: string;
      }[];
    }).items;
  };
  let alice = (await accountsOf()).find((item) => item.id === w.account.id);
  assert.ok(alice !== undefined);
  assert.equal(alice.connected, false);
  assert.match(alice.disabledReason ?? '', /disconnected from the CLI/i, 'the disabled state carries its reason');
  assert.ok(typeof alice.disabledAt === 'string');

  await w.repo.updateSiloAccount({
    ...before,
    credentialError: CREDENTIAL_REENTRY_REASON,
    disabledAt: undefined,
  });
  alice = (await accountsOf()).find((item) => item.id === w.account.id);
  assert.ok(alice !== undefined);
  assert.equal(alice.credentialError, CREDENTIAL_REENTRY_REASON, 'the credential-re-entry reason is served');
  assert.equal(alice.connected, false, 'the faulted account is not reported as connected');
});

test('a silo that refuses a poll disables the account, and its error is the reason shown on the page', async (t) => {
  const baseExtension = fakeExtension({ disposition: () => 'disable' });
  const extension: FakeExtension = {
    ...baseExtension,
    async fetchItems() {
      throw new SiloError('token revoked by the silo', 401);
    },
  };
  const w = await walkthrough({ extension });
  const scheduler = new PollScheduler({
    repo: w.repo,
    registry: w.registry,
    clock: w.clock,
    poll: (siloAccountId) => w.pipeline.recordPoll(siloAccountId),
  });
  const report = await scheduler.tick();
  assert.equal(report.runs[0]?.outcome, 'disabled');

  let localBaseUrl = '';
  const admin = new AdminSurface({
    pipeline: w.pipeline,
    repository: w.repo,
    registry: w.registry,
    token: ADMIN_TOKEN,
    localBaseUrl: () => localBaseUrl,
    ownSites: OWN_SITES,
  });
  const server = new LuigiHttpServer({
    pipeline: w.pipeline,
    host: '127.0.0.1',
    port: 0,
    admin,
  });
  t.after(() => server.close());
  const bound = await server.start();
  localBaseUrl = `http://127.0.0.1:${bound.port}`;
  const cookie = await enterAdmin(localBaseUrl);

  const response = await fetch(`${localBaseUrl}/admin/api/silo-accounts`, {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  const payload = (await response.json()) as { items: { connected: boolean }[] };
  assert.equal(payload.items[0]?.connected, false);
  assert.ok(
    JSON.stringify(payload.items).includes('token revoked by the silo'),
    'the error that disabled the account is the reason served',
  );
});

test('the own-sites page is a data-free shell whose client loads the configured domains from the JSON API', async (t) => {
  const { base } = await adminFixture(t);
  const cookie = await enterAdmin(base);

  const html = await viewHtml(base, '/admin/own-sites', cookie);
  assert.equal(elementsWithClass(html, 'own-sites').length, 0, 'no domain list is server-rendered');
  for (const domain of OWN_SITES) {
    assert.equal(html.includes(domain), false, `the shell carries no ${domain} data`);
  }
  const moduleScript = elementsOfTag(html, 'script').find(
    (element) => attributeOf(element, 'src') === '/admin/client/own-sites.js',
  );
  assert.ok(moduleScript !== undefined, 'the shell names the own-sites module');
  assert.equal(attributeOf(moduleScript, 'type'), 'module');
  assert.ok(
    elementsOf(html).some((element) => attributeOf(element, 'data-own-sites-root') !== undefined),
    'the shell carries the page mount',
  );
  assert.equal(/<form\b|<input\b|<button\b|<textarea\b|<select\b/i.test(html), false);

  const listed = await fetch(`${base}/admin/api/own-sites`, { headers: { cookie } });
  assert.equal(listed.status, 200);
  assert.match(listed.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await listed.json(), { items: OWN_SITES.map((domain) => ({ domain })) });
  assert.equal((await fetch(`${base}/admin/api/own-sites`)).status, 401);
  assert.equal(
    (
      await fetch(`${base}/admin/api/own-sites`, {
        headers: { cookie: `${ADMIN_COOKIE_NAME}=wrong` },
      })
    ).status,
    401,
  );
});

test('the running service serves normalized own sites in configuration order from the JSON API', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-admin-'));
  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['first.example', 'https://Second.Example/path'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    { env: adminEnvironment(ADMIN_TOKEN) },
  );
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension());
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    idleSleepMs: 50,
    deliveryIntervalMs: 50,
  });
  t.after(async () => {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${service.address.port}`;
  const response = await fetch(`${base}/admin/api/own-sites`, {
    headers: { authorization: ADMIN_TOKEN },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    items: [{ domain: 'first.example' }, { domain: 'second.example' }],
  });

  const page = await fetch(`${base}/admin/own-sites`, {
    headers: { authorization: ADMIN_TOKEN },
  });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<script type="module" src="\/admin\/client\/own-sites\.js"><\/script>/);
  assert.equal(html.includes('first.example'), false, 'the shell carries no configured domain');
  assert.equal(html.includes('second.example'), false);

  const module = await fetch(`${base}/admin/client/own-sites.js`, {
    headers: { authorization: ADMIN_TOKEN },
  });
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type') ?? '', /^text\/javascript/);
  assert.match(await module.text(), /fetchAdminJson/);
});
