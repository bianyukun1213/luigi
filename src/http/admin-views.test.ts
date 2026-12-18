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
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension } from '../fixtures/fake-extension.ts';
import { item, link, testCredentialCipher, walkthrough } from '../fixtures/harness.ts';
import type { Walkthrough } from '../fixtures/harness.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import { PollScheduler } from '../scheduling/poll-scheduler.ts';
import { startService } from '../service/service.ts';
import { ADMIN_COOKIE_NAME, AdminSurface } from './admin.ts';
import { LuigiHttpServer } from './http-server.ts';

/**
 * Ticket 05: the read-only admin views of accounts and own sites.
 *
 * Every assertion is what a browser sees on the loopback listener: the
 * management link's cookie and redirect, the 401s, the rendered account rows,
 * and the own-sites list.
 */

const ADMIN_TOKEN = 'management-secret';
const OWN_SITES = ['own.example', 'second.example'];

interface AdminFixture {
  readonly w: Walkthrough;
  readonly base: string;
  readonly page: { readonly opaqueId: string };
}

async function adminFixture(t: TestContext): Promise<AdminFixture> {
  const w = await walkthrough({
    ownSites: OWN_SITES,
    items: [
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

function listedOwnSites(html: string): string[] {
  const list = /<ul class="own-sites">([\s\S]*?)<\/ul>/.exec(html);
  assert.ok(list !== null, 'the own-sites list is present');
  const body = list[1] ?? '';
  return [...body.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((entry) => entry[1] ?? '');
}

test('the management link sets an HttpOnly SameSite=Strict cookie, redirects token-free, and the cookie alone opens the views', async (t) => {
  const { base, page } = await adminFixture(t);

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
  assert.ok(html.includes('@alice@fake.example'), 'the account list is rendered');

  const ownSitesWithCookie = await fetch(`${base}/admin/own-sites`, {
    headers: { cookie: cookiePair },
  });
  assert.equal(ownSitesWithCookie.status, 200);

  // No credentials at all: both admin views are 401.
  assert.equal((await fetch(`${base}/admin`)).status, 401);
  assert.equal((await fetch(`${base}/admin/own-sites`)).status, 401);
  // A missing token with a wrong cookie, and a wrong token with no cookie.
  assert.equal(
    (await fetch(`${base}/admin`, { headers: { cookie: `${ADMIN_COOKIE_NAME}=wrong` } })).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${base}/admin/own-sites`, {
        headers: { cookie: `${ADMIN_COOKIE_NAME}=wrong` },
      })
    ).status,
    401,
  );
  assert.equal(
    (await fetch(`${base}/admin?token=wrong`, { redirect: 'manual' })).status,
    401,
  );
  assert.equal(
    (await fetch(`${base}/admin/own-sites?token=wrong`, { redirect: 'manual' })).status,
    401,
  );

  // The public source page stays reachable with no token and no cookie.
  const source = await fetch(`${base}/i/${page.opaqueId}`);
  assert.equal(source.status, 200);
  assert.equal(source.headers.get('set-cookie'), null);
});

test('rendered admin pages after the first visit contain the token in no link and no form action', async (t) => {
  const { base } = await adminFixture(t);
  const cookie = await enterAdmin(base);

  for (const path of ['/admin', '/admin/own-sites', '/admin/mappings']) {
    const html = await viewHtml(base, path, cookie);
    assert.equal(html.includes(ADMIN_TOKEN), false, `${path} does not embed the token`);
    assert.equal(
      /<form\b|<input\b|<button\b|<textarea\b|<select\b/i.test(html),
      false,
      `${path} offers no edit control or mutating form`,
    );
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

  const html = await viewHtml(base, '/admin', cookie);
  assert.ok(html.includes('Fake Application'));
  assert.ok(html.includes('fake'));
  assert.ok(html.includes('Alice'));
  assert.ok(html.includes('@alice@fake.example'));
  assert.ok(html.includes('Bob'));
  assert.ok(html.includes('@bob@fake.example'));
  assert.match(html, /Last successful poll/i);
  assert.match(html, /Last delivery/i);
  assert.match(html, /Current interval/i);
  assert.ok(html.includes('2026-01-01T00:00:00.000Z'), 'the last successful poll time');
  assert.ok(html.includes('2026-01-01T00:05:00.000Z'), 'the last delivery time');
  assert.ok(html.includes('300000'), 'the current interval in milliseconds');
  assert.match(html, /5 min/i);
});

test('a disconnected account and one that needs its credential entered again are shown with their reasons', async (t) => {
  const { base, w } = await adminFixture(t);
  const cookie = await enterAdmin(base);
  const before = await w.repo.getSiloAccount(w.account.id);
  assert.ok(before !== undefined);

  await w.pipeline.disconnectAccount(w.account.id);
  let html = await viewHtml(base, '/admin', cookie);
  assert.match(html, /Disabled/i);
  assert.match(html, /disconnected from the CLI/i, 'the disabled state carries its reason');

  await w.repo.updateSiloAccount({
    ...before,
    credentialError: CREDENTIAL_REENTRY_REASON,
    disabledAt: undefined,
  });
  html = await viewHtml(base, '/admin', cookie);
  assert.match(html, /credential entered again/i);
  assert.ok(html.includes(CREDENTIAL_REENTRY_REASON), 'the credential-re-entry reason is shown');
  assert.equal(html.includes('state-connected'), false, 'the faulted account is not shown as connected');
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

  const html = await viewHtml(localBaseUrl, '/admin', cookie);
  assert.match(html, /Disabled/i);
  assert.ok(
    html.includes('token revoked by the silo'),
    'the error that disabled the account is the reason shown',
  );
});

test('the own-sites view lists exactly the configured ownSites and offers no edit control', async (t) => {
  const { base } = await adminFixture(t);
  const cookie = await enterAdmin(base);

  const html = await viewHtml(base, '/admin/own-sites', cookie);
  assert.deepEqual(listedOwnSites(html), OWN_SITES);
  assert.equal(html.includes('other.example'), false);
  assert.equal(/<form\b|<input\b|<button\b|<textarea\b|<select\b/i.test(html), false);
});

test('the running service serves the configured ownSites in the own-sites view', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-admin-'));
  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['first.example', 'https://Second.Example/path'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: '127.0.0.1:0',
      adminToken: ADMIN_TOKEN,
    }),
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
  const response = await fetch(`${base}/admin/own-sites`, {
    headers: { authorization: ADMIN_TOKEN },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(listedOwnSites(await response.text()), ['first.example', 'second.example']);
});
