import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type { OutcomeScript } from '../fixtures/test-doubles.ts';
import { item, link, walkthrough } from '../fixtures/harness.ts';
import type { Walkthrough } from '../fixtures/harness.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import { skippedOutcome } from '../fixtures/test-doubles.ts';
import { ADMIN_COOKIE_NAME, AdminSurface } from './admin.ts';
import { LuigiHttpServer } from './http-server.ts';

/**
 * Ticket 06: interaction delivery views and manual resend.
 *
 * Every assertion is made through the loopback HTTP surface: what the browser
 * sees on the interaction pages, and what a resent target's next attempt does.
 */

const ADMIN_TOKEN = 'management-secret';
const OWN_SITES = ['own.example'];

interface ViewsFixture {
  readonly w: Walkthrough;
  readonly base: string;
  readonly cookie: string;
  readonly poll: Awaited<ReturnType<Walkthrough['pipeline']['recordPoll']>>;
  readonly transport: ScriptedTransport;
}

async function viewsFixture(
  t: TestContext,
  options: {
    readonly items: ReturnType<typeof item>[];
    readonly script?: OutcomeScript;
    readonly ownSites?: readonly string[];
  },
): Promise<ViewsFixture> {
  const transport = new ScriptedTransport(options.script);
  const w = await walkthrough({
    items: options.items,
    ownSites: options.ownSites ?? OWN_SITES,
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);

  let localBaseUrl = '';
  const admin = new AdminSurface({
    pipeline: w.pipeline,
    repository: w.repo,
    registry: w.registry,
    token: ADMIN_TOKEN,
    ownSites: options.ownSites ?? OWN_SITES,
    localBaseUrl: () => localBaseUrl,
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
  return { w, base: localBaseUrl, cookie, poll, transport };
}

async function enterAdmin(base: string): Promise<string> {
  const response = await fetch(`${base}/admin?token=${encodeURIComponent(ADMIN_TOKEN)}`, {
    redirect: 'manual',
  });
  assert.equal(response.status, 302);
  const setCookie = response.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

async function getHtml(base: string, path: string, cookie: string): Promise<string> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(response.status, 200, `${path} is served with the cookie`);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  return response.text();
}

test('an interaction view lists each target with state, attempts, last reason or error, status code, and endpoint', async (t) => {
  const { w, base, cookie, poll } = await viewsFixture(t, {
    items: [
      item({ id: 'rejected-1', classified: 'like-of', links: [link('https://own.example/post/rejected')] }),
      item({ id: 'temporary-1', classified: 'like-of', links: [link('https://own.example/post/temporary')] }),
      item({ id: 'no-endpoint-1', classified: 'like-of', links: [link('https://own.example/post/no-endpoint')] }),
    ],
    script: (request) => {
      if (request.target.endsWith('/rejected')) {
        return {
          kind: 'failed',
          reason: 'client-error',
          error: 'the endpoint answered 404',
          statusCode: 404,
          endpoint: 'https://own.example/webmention',
        };
      }
      if (request.target.endsWith('/temporary')) {
        return {
          kind: 'error',
          reason: 'server-error',
          error: 'the endpoint answered 503',
          statusCode: 503,
          endpoint: 'https://own.example/webmention',
        };
      }
      return skippedOutcome('no-endpoint');
    },
  });
  assert.equal(poll.sourcePagesMinted.length, 3);
  const [rejected, temporary, noEndpoint] = await w.repo.listInteractions(w.account.id);
  assert.ok(rejected !== undefined && temporary !== undefined && noEndpoint !== undefined);

  const list = await getHtml(base, '/admin/interactions', cookie);
  for (const interaction of [rejected, temporary, noEndpoint]) {
    assert.ok(
      list.includes(`href="/admin/interactions/${interaction.id}"`),
      'the interaction list links to each interaction view',
    );
  }
  const landing = await getHtml(base, '/admin', cookie);
  assert.equal(
    landing.includes(`href="/admin/interactions/${rejected.id}"`),
    false,
    'the Accounts landing page carries no interaction rows',
  );

  const rejectedHtml = await getHtml(base, `/admin/interactions/${rejected.id}`, cookie);
  assert.match(rejectedHtml, /class="target"/);
  assert.ok(rejectedHtml.includes('https://own.example/post/rejected'));
  assert.ok(rejectedHtml.includes('failed'));
  assert.ok(rejectedHtml.includes('client-error'));
  assert.ok(rejectedHtml.includes('the endpoint answered 404'));
  assert.ok(rejectedHtml.includes('404'));
  assert.ok(rejectedHtml.includes('https://own.example/webmention'));
  assert.match(rejectedHtml, /attempts?[\s\S]{0,80}>1</);
  assert.match(rejectedHtml, /the destination rejected it/i);

  const temporaryHtml = await getHtml(base, `/admin/interactions/${temporary.id}`, cookie);
  assert.ok(temporaryHtml.includes('https://own.example/post/temporary'));
  assert.ok(temporaryHtml.includes('error'));
  assert.ok(temporaryHtml.includes('server-error'));
  assert.ok(temporaryHtml.includes('the endpoint answered 503'));
  assert.ok(temporaryHtml.includes('503'));
  assert.ok(temporaryHtml.includes('https://own.example/webmention'));
  assert.match(temporaryHtml, /the destination was temporarily unreachable/i);

  const noEndpointHtml = await getHtml(base, `/admin/interactions/${noEndpoint.id}`, cookie);
  assert.ok(noEndpointHtml.includes('https://own.example/post/no-endpoint'));
  assert.ok(noEndpointHtml.includes('skipped'));
  assert.ok(noEndpointHtml.includes('no-endpoint'));
  assert.match(noEndpointHtml, /no Webmention endpoint was found/i);
});

test('a targetless interaction waits with the waiting wording while refused observations stay in the examined window', async (t) => {
  const { w, base, cookie, transport } = await viewsFixture(t, {
    items: [
      item({
        id: 'outside-1',
        classified: 'like-of',
        links: [link('https://friend.example/post/1')],
      }),
      item({
        id: 'private-1',
        classified: 'like-of',
        isPublic: false,
        links: [link('https://own.example/post/1')],
      }),
      item({
        id: 'connected-like-1',
        classified: 'like-of',
        author: '@alice@fake.example',
        links: [link('https://own.example/post/1')],
      }),
    ],
  });

  const records = await w.repo.listInteractions(w.account.id);
  assert.equal(records.length, 2, 'the private observation still gets no stored record');
  const outside = records.find((record) => record.siloItemId === 'outside-1');
  assert.ok(outside !== undefined);
  const connectedLike = records.find((record) => record.siloItemId === 'connected-like-1');
  assert.ok(
    connectedLike !== undefined,
    'the public interaction by the connected identity is recorded like any other author',
  );
  assert.equal(connectedLike.type, 'like-of');
  assert.equal(connectedLike.authorIdentity, '@alice@fake.example');
  const connectedLikePage = await w.repo.findSourcePageByInteraction(connectedLike.id);
  assert.ok(connectedLikePage !== undefined);
  assert.deepEqual(
    (await w.repo.listTargets(connectedLikePage.id)).map((target) => target.targetUrl),
    ['https://own.example/post/1'],
  );
  assert.equal(
    transport.requests.some((request) => request.target === 'https://own.example/post/1'),
    true,
  );
  assert.equal(
    await w.repo.findSourcePageByInteraction(outside.id),
    undefined,
    'the targetless interaction has no source page',
  );

  const detail = await getHtml(base, `/admin/interactions/${outside.id}`, cookie);
  assert.ok(detail.includes('No source page has been minted for this item.'));
  assert.ok(detail.includes('No own-site target yet; no source page has been created.'));
  assert.equal(detail.includes('produced no Webmention'), false);
  assert.equal(detail.includes('no target matched the configured own sites'), false);
  assert.ok(detail.includes('https://friend.example/post/1'), 'the reported links are shown');

  const list = await getHtml(base, '/admin/interactions', cookie);
  assert.match(list, /produced no Webmention/i);
  assert.ok(list.includes('not public on the silo'), 'the list explains the non-public refusal');
  assert.equal(list.includes("the user's own action"), false);
  assert.ok(list.includes('data-silo-item-id="private-1"'));
  assert.equal(
    list.includes('data-silo-item-id="connected-like-1"'),
    false,
    'an admitted interaction by the connected identity is not in the examined window',
  );
  assert.ok(list.includes('connected-like-1'), 'its recorded interaction row is listed');
  assert.equal(
    list.includes(`data-interaction-id="${outside.id}"`),
    false,
    'the default Interactions view omits the targetless interaction',
  );
  const all = await getHtml(base, '/admin/interactions?scope=all', cookie);
  assert.match(all, /<h2>Examined without a Webmention<\/h2>/);
  assert.ok(all.includes('not public on the silo'));
  assert.ok(all.includes('data-silo-item-id="private-1"'));
  assert.ok(
    all.includes(`data-interaction-id="${outside.id}"`),
    'the all-interactions view lists the targetless interaction',
  );
  assert.match(
    all,
    new RegExp(
      `<tr class="interaction" data-interaction-id="${outside.id}">` +
        '[\\s\\S]*?No own-site target yet; no source page has been created\\.[\\s\\S]*?</tr>',
    ),
  );
  assert.deepEqual(
    w.pipeline.examinedWithoutWebmention().map((entry) => [entry.siloItemId, entry.reason]),
    [['private-1', 'not public on the silo']],
  );
  const landing = await getHtml(base, '/admin', cookie);
  assert.equal(
    landing.includes('not public on the silo'),
    false,
    'the examined-without-a-Webmention window lives on the Interactions tab only',
  );
});

test('a failed target can be resent with the browser cookie and is attempted immediately', async (t) => {
  const { w, base, cookie, transport } = await viewsFixture(t, {
    items: [
      item({
        id: 'resend-1',
        classified: 'like-of',
        links: [link('https://own.example/post/resend')],
      }),
    ],
    script: (_request, attempt) =>
      attempt === 1
        ? {
            kind: 'failed',
            reason: 'client-error',
            error: 'the endpoint answered 404',
            statusCode: 404,
            endpoint: 'https://own.example/webmention',
          }
        : { kind: 'sent', endpoint: 'https://own.example/webmention', statusCode: 200 },
  });

  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [failed] = await w.repo.listTargets(page.id);
  assert.ok(failed !== undefined);
  assert.equal(failed.state, 'failed');
  assert.equal(transport.requests.length, 1);

  const detail = await getHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  const action = resendAction(detail);
  assert.equal(action.startsWith('/admin/targets/'), true);
  assert.equal(action.includes(ADMIN_TOKEN), false, 'the form action carries no token');
  assert.match(detail, /<form[^>]*method="post"/i);
  assert.equal(/<input\b|<textarea\b|<select\b/i.test(detail), false);

  const response = await fetch(`${base}${action}`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), `/admin/interactions/${interaction.id}`);

  const updated = await w.repo.getTarget(failed.id);
  assert.equal(updated?.state, 'sent');
  assert.equal(updated?.attempts, 2, 'the attempt count keeps counting from the first try');
  assert.equal(updated?.statusCode, 200);
  assert.equal(updated?.lastReason, undefined);
  assert.equal(transport.requests.length, 2, 'the next attempt happened without an edit or a wait');

  const after = await getHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  assert.match(after, /<tr class="target"[\s\S]*?sent[\s\S]*?attempts">2</);
  assert.ok(
    after.includes(
      `<form class="resend" method="post" action="/admin/targets/${encodeURIComponent(failed.id)}/resend">` +
        '<button type="submit">Re-send anyway</button></form>',
    ),
    'a delivered target offers the separately labelled Re-send anyway form',
  );
});

test('an errored target is resent without waiting for its retry time', async (t) => {
  const { w, base, cookie, transport } = await viewsFixture(t, {
    items: [
      item({
        id: 'retry-1',
        classified: 'like-of',
        links: [link('https://own.example/post/retry')],
      }),
    ],
    script: (_request, attempt) =>
      attempt === 1
        ? {
            kind: 'error',
            reason: 'server-error',
            error: 'the endpoint answered 503',
            statusCode: 503,
            endpoint: 'https://own.example/webmention',
          }
        : { kind: 'sent', endpoint: 'https://own.example/webmention', statusCode: 200 },
  });

  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [errored] = await w.repo.listTargets(page.id);
  assert.ok(errored !== undefined);
  assert.equal(errored.state, 'error');
  assert.ok((errored.nextAttemptAt?.getTime() ?? 0) > w.clock.now().getTime());
  assert.equal(transport.requests.length, 1);

  const detail = await getHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  const action = resendAction(detail);
  // The clock has not moved, so the retry time is still in the future.
  const response = await fetch(`${base}${action}`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(response.status, 303);

  const updated = await w.repo.getTarget(errored.id);
  assert.equal(updated?.state, 'sent');
  assert.equal(updated?.attempts, 2);
  assert.equal(updated?.nextAttemptAt, undefined);
  assert.equal(transport.requests.length, 2);
});

test('resending one target leaves the other targets and their state undisturbed', async (t) => {
  let resendAttempts = 0;
  const { w, base, cookie, transport } = await viewsFixture(t, {
    items: [
      item({
        id: 'two-targets-1',
        classified: 'in-reply-to',
        links: [
          link('https://own.example/post/resend'),
          link('https://own.example/post/other'),
        ],
      }),
    ],
    script: (request) => {
      if (request.target.endsWith('/other')) {
        return skippedOutcome('no-endpoint');
      }
      resendAttempts += 1;
      return resendAttempts === 1
        ? {
            kind: 'failed',
            reason: 'client-error',
            error: 'the endpoint answered 404',
            statusCode: 404,
            endpoint: 'https://own.example/webmention',
          }
        : { kind: 'sent', endpoint: 'https://own.example/webmention', statusCode: 200 };
    },
  });

  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const targets = await w.repo.listTargets(page.id);
  const failed = targets.find((target) => target.targetUrl.endsWith('/resend'));
  const other = targets.find((target) => target.targetUrl.endsWith('/other'));
  assert.ok(failed !== undefined && other !== undefined);
  const otherBefore = structuredClone(other);
  assert.equal(transport.requests.length, 2);

  const detail = await getHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  const forms = [...detail.matchAll(/<form\b[^>]*action="([^"]*)"/gi)];
  assert.equal(forms.length, 1, 'only the failed target offers a resend form');
  assert.ok((forms[0]?.[1] ?? '').includes(encodeURIComponent(failed.id)));

  const response = await fetch(`${base}${forms[0]?.[1] ?? ''}`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(response.status, 303);

  assert.equal((await w.repo.getTarget(failed.id))?.state, 'sent');
  assert.deepEqual(await w.repo.getTarget(other.id), otherBefore);
  assert.equal(
    transport.requests.length,
    3,
    'only the resent target is attempted again; the skipped target is left alone',
  );
});

test('a resend request without the cookie is rejected and changes nothing', async (t) => {
  const { w, base, cookie, transport } = await viewsFixture(t, {
    items: [
      item({
        id: 'guarded-1',
        classified: 'like-of',
        links: [link('https://own.example/post/guarded')],
      }),
    ],
    script: () => ({
      kind: 'failed',
      reason: 'client-error',
      error: 'the endpoint answered 404',
      statusCode: 404,
      endpoint: 'https://own.example/webmention',
    }),
  });
  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [failed] = await w.repo.listTargets(page.id);
  assert.ok(failed !== undefined);
  const detail = await getHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  const action = resendAction(detail);
  const before = structuredClone(failed);

  assert.equal((await fetch(`${base}${action}`, { method: 'POST' })).status, 401);
  assert.equal(
    (
      await fetch(`${base}${action}`, {
        method: 'POST',
        headers: { cookie: `${ADMIN_COOKIE_NAME}=wrong` },
      })
    ).status,
    401,
  );
  assert.deepEqual(await w.repo.getTarget(failed.id), before);
  assert.equal(transport.requests.length, 1);
  assert.equal((await fetch(`${base}${action}`)).status, 401);
});

test('a sent target offers Re-send anyway, skipped targets stay non-resendable, and the read-only views offer no other write', async (t) => {
  const { w, base, cookie, transport } = await viewsFixture(t, {
    items: [
      item({
        id: 'sent-1',
        classified: 'like-of',
        links: [
          link('https://own.example/post/sent'),
          link('https://own.example/post/skipped'),
        ],
      }),
    ],
    script: (request) =>
      request.target.endsWith('/skipped')
        ? skippedOutcome('no-endpoint')
        : { kind: 'sent', endpoint: 'https://own.example/webmention', statusCode: 200 },
  });
  const interaction = (await w.repo.listInteractions(w.account.id))[0];
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const targets = await w.repo.listTargets(page.id);
  const sent = targets.find((target) => target.targetUrl.endsWith('/sent'));
  const skipped = targets.find((target) => target.targetUrl.endsWith('/skipped'));
  assert.ok(sent !== undefined && skipped !== undefined);
  assert.equal(sent.state, 'sent');
  assert.equal(skipped.state, 'skipped');
  const skippedBefore = structuredClone(skipped);
  assert.equal(transport.requests.length, 2);

  const detail = await getHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  assert.ok(
    detail.includes(
      `<form class="resend" method="post" action="/admin/targets/${encodeURIComponent(sent.id)}/resend">` +
        '<button type="submit">Re-send anyway</button></form>',
    ),
    'a sent target has a separately labelled Re-send anyway form',
  );
  const skippedRow = new RegExp(
    `<tr class="target" data-target-id="${skipped.id}">[\\s\\S]*?</tr>`,
  ).exec(detail);
  assert.ok(skippedRow !== null, 'the skipped target has a row');
  assert.equal(
    /<form\b|<button\b/i.test(skippedRow[0]),
    false,
    'a skipped target shows no resend control',
  );
  assert.equal(skippedRow[0].includes('/resend'), false, 'a skipped target shows no resend action');
  assert.equal(detail.match(/<form\b/g)?.length, 1, 'only the sent target offers a resend form');
  assert.equal(detail.includes(ADMIN_TOKEN), false);

  const response = await fetch(`${base}/admin/targets/${encodeURIComponent(sent.id)}/resend`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), `/admin/interactions/${interaction.id}`);
  const resent = await w.repo.getTarget(sent.id);
  assert.equal(resent?.state, 'sent');
  assert.equal(resent?.attempts, 2);
  assert.equal(transport.requests.length, 3);

  const refused = await fetch(`${base}/admin/targets/${encodeURIComponent(skipped.id)}/resend`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(refused.status, 409, 'a skipped target stays non-resendable');
  assert.deepEqual(await w.repo.getTarget(skipped.id), skippedBefore);
  assert.equal(transport.requests.length, 3);
  assert.equal(
    (
      await fetch(`${base}/admin/targets/${encodeURIComponent(sent.id)}/resend`, {
        headers: { cookie },
      })
    ).status,
    405,
  );

  for (const path of ['/admin/own-sites', '/admin/interactions']) {
    const html = await getHtml(base, path, cookie);
    assert.equal(/<form\b|<button\b|<input\b|<textarea\b|<select\b/i.test(html), false, path);
    assert.equal(html.includes(ADMIN_TOKEN), false, path);
  }
  const accountsHtml = await getHtml(base, '/admin', cookie);
  assert.equal(accountsHtml.includes(ADMIN_TOKEN), false, '/admin');
  assert.match(accountsHtml, /<form\b/i, '/admin offers the ticket 35 account controls');
  for (const attribute of detail.matchAll(/\b(?:href|action)\s*=\s*"([^"]*)"/gi)) {
    const value = attribute[1] ?? '';
    assert.equal(value.includes(ADMIN_TOKEN), false);
    assert.equal(decodeURIComponent(value).includes(ADMIN_TOKEN), false);
  }
});

function resendAction(html: string): string {
  const match = /<form\b[^>]*action="([^"]*)"/i.exec(html);
  assert.ok(match !== null, 'the resend form is rendered');
  return match[1] ?? '';
}
