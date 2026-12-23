import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type { OutcomeScript } from '../support/doubles/test-doubles.ts';
import { item, link, walkthrough } from '../support/harness/harness.ts';
import type { Walkthrough } from '../support/harness/harness.ts';
import { ScriptedTransport, skippedOutcome } from '../support/doubles/test-doubles.ts';
import { AdminSurface } from '../../src/http/admin.ts';
import { LuigiHttpServer } from '../../src/http/http-server.ts';

/**
 * Ticket 06 and ticket 49: interaction delivery resources and manual target
 * resend through the real loopback HTTP surface.
 *
 * Every assertion goes through the RESTful admin API with the browser cookie:
 * what one interaction detail embeds for each target, what the examined
 * collection keeps, and what a resend attempt does to the target row in the
 * delivery state policy.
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

interface JsonResource {
  readonly [key: string]: unknown;
}

async function getJson(
  base: string,
  path: string,
  cookie: string,
  expectedStatus = 200,
): Promise<JsonResource> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(response.status, expectedStatus, `GET ${path}`);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  return (await response.json()) as JsonResource;
}

async function postResend(
  base: string,
  targetId: string,
  cookie: string,
): Promise<{ readonly status: number; readonly body: JsonResource }> {
  const response = await fetch(
    `${base}/admin/api/targets/${encodeURIComponent(targetId)}/resends`,
    { method: 'POST', headers: { cookie } },
  );
  return { status: response.status, body: (await response.json()) as JsonResource };
}

interface TargetResource {
  readonly id: string;
  readonly sourcePageId: string;
  readonly targetUrl: string;
  readonly state: string;
  readonly attempts: number;
  readonly lastAttemptAt: string | null;
  readonly nextAttemptAt: string | null;
  readonly endpoint: string | null;
  readonly statusCode: number | null;
  readonly statusUrl: string | null;
  readonly lastReason: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reasonText: string;
  readonly resendable: boolean;
  readonly resendLabel: string | null;
}

interface InteractionDetail {
  readonly id: string;
  readonly type: string;
  readonly siloItemId: string;
  readonly links: readonly { readonly url: string; readonly role: string }[];
  readonly sourcePage: { readonly state: string; readonly localPath: string; readonly publicUrl: string | null } | null;
  readonly targets: readonly TargetResource[];
  readonly gone: boolean;
}

function asDetail(resource: JsonResource): InteractionDetail {
  return resource as unknown as InteractionDetail;
}

test('the interaction detail resource lists each target with state, attempts, last reason or error, status code, and endpoint', async (t) => {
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

  const list = await getJson(base, '/admin/api/interactions', cookie);
  assert.equal(list['scope'], 'default');
  const listItems = list['items'] as readonly { readonly id: string; readonly targets: readonly { readonly state: string }[] }[];
  for (const interaction of [rejected, temporary, noEndpoint]) {
    const row = listItems.find((entry) => entry.id === interaction.id);
    assert.ok(row !== undefined, 'the interaction list includes each target-bearing interaction');
    assert.equal(row.targets.length, 1);
  }

  const landing = await fetch(`${base}/admin`, { headers: { cookie } });
  assert.equal(landing.status, 200);
  const landingHtml = await landing.text();
  assert.equal(
    landingHtml.includes(`/admin/interactions/${rejected.id}`),
    false,
    'the Accounts landing page carries no interaction rows',
  );

  const targetOf = async (interactionId: string) => {
    const page = await w.repo.findSourcePageByInteraction(interactionId);
    assert.ok(page !== undefined);
    const [target] = await w.repo.listTargets(page.id);
    assert.ok(target !== undefined);
    return target;
  };
  const rejectedTarget = await targetOf(rejected.id);
  const temporaryTarget = await targetOf(temporary.id);
  const noEndpointTarget = await targetOf(noEndpoint.id);

  const rejectedDetail = asDetail(
    await getJson(base, `/admin/api/interactions/${rejected.id}`, cookie),
  );
  assert.equal(rejectedDetail.type, 'like-of');
  assert.equal(rejectedDetail.siloItemId, 'rejected-1');
  assert.ok(rejectedDetail.sourcePage !== null);
  assert.equal(rejectedDetail.sourcePage.state, 'live');
  const rejectedResource = rejectedDetail.targets[0];
  assert.ok(rejectedResource !== undefined);
  assert.equal(rejectedResource.id, rejectedTarget.id);
  assert.equal(rejectedResource.targetUrl, 'https://own.example/post/rejected');
  assert.equal(rejectedResource.state, 'failed');
  assert.equal(rejectedResource.attempts, 1);
  assert.equal(rejectedResource.lastReason, 'client-error');
  assert.equal(rejectedResource.endpoint, 'https://own.example/webmention');
  assert.equal(rejectedResource.statusCode, 404);
  assert.match(rejectedResource.reasonText, /the destination rejected it/i);
  assert.equal(rejectedResource.lastError, 'the endpoint answered 404');
  assert.equal(rejectedResource.resendable, true);
  assert.equal(rejectedResource.resendLabel, 'Resend');
  assert.equal(rejectedResource.lastAttemptAt !== null, true);
  assert.equal(rejectedResource.nextAttemptAt, null);

  const temporaryResource = asDetail(
    await getJson(base, `/admin/api/interactions/${temporary.id}`, cookie),
  ).targets[0];
  assert.ok(temporaryResource !== undefined);
  assert.equal(temporaryResource.id, temporaryTarget.id);
  assert.equal(temporaryResource.targetUrl, 'https://own.example/post/temporary');
  assert.equal(temporaryResource.state, 'error');
  assert.equal(temporaryResource.attempts, 1);
  assert.equal(temporaryResource.lastReason, 'server-error');
  assert.equal(temporaryResource.endpoint, 'https://own.example/webmention');
  assert.equal(temporaryResource.statusCode, 503);
  assert.match(temporaryResource.reasonText, /the destination was temporarily unreachable/i);
  assert.equal(temporaryResource.lastError, 'the endpoint answered 503');
  assert.equal(temporaryResource.nextAttemptAt !== null, true);
  assert.equal(temporaryResource.resendable, true);
  assert.equal(temporaryResource.resendLabel, 'Resend');

  const noEndpointResource = asDetail(
    await getJson(base, `/admin/api/interactions/${noEndpoint.id}`, cookie),
  ).targets[0];
  assert.ok(noEndpointResource !== undefined);
  assert.equal(noEndpointResource.id, noEndpointTarget.id);
  assert.equal(noEndpointResource.targetUrl, 'https://own.example/post/no-endpoint');
  assert.equal(noEndpointResource.state, 'skipped');
  assert.equal(noEndpointResource.lastReason, 'no-endpoint');
  assert.equal(noEndpointResource.statusCode, null);
  assert.equal(noEndpointResource.endpoint, null);
  assert.equal(noEndpointResource.lastError, null);
  assert.match(noEndpointResource.reasonText, /no Webmention endpoint was found/i);
  assert.equal(noEndpointResource.resendable, false);
  assert.equal(noEndpointResource.resendLabel, null);
});

test('a targetless interaction waits in the all-interactions resource while refused observations stay in the examined collection', async (t) => {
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

  const detail = asDetail(await getJson(base, `/admin/api/interactions/${outside.id}`, cookie));
  assert.equal(detail.sourcePage, null);
  assert.deepEqual(detail.targets, []);
  assert.equal(detail.gone, false);
  assert.ok(
    detail.links.some((entry) => entry.url === 'https://friend.example/post/1'),
    'the reported links stay on the detail resource',
  );

  const defaultList = await getJson(base, '/admin/api/interactions', cookie);
  const defaultItems = defaultList['items'] as readonly { readonly id: string }[];
  assert.equal(
    defaultItems.some((entry) => entry.id === outside.id),
    false,
    'the default interactions collection omits the targetless interaction',
  );
  assert.ok(defaultItems.some((entry) => entry.id === connectedLike.id));

  const allList = await getJson(base, '/admin/api/interactions?scope=all', cookie);
  assert.equal(allList['scope'], 'all');
  const allItems = allList['items'] as readonly {
    readonly id: string;
    readonly gone: boolean;
    readonly targets: readonly unknown[];
  }[];
  const waiting = allItems.find((entry) => entry.id === outside.id);
  assert.ok(waiting !== undefined, 'the all-interactions collection includes the targetless interaction');
  assert.equal(waiting.targets.length, 0);
  assert.equal(waiting.gone, false);

  const examined = await getJson(base, '/admin/api/examined-interactions', cookie);
  const examinedItems = examined['items'] as readonly {
    readonly siloItemId: string;
    readonly reason: string;
  }[];
  assert.deepEqual(
    examinedItems.map((entry) => [entry.siloItemId, entry.reason]),
    [['private-1', 'not public on the silo']],
  );
  assert.equal(
    examinedItems.some((entry) => entry.siloItemId === 'connected-like-1'),
    false,
    'an admitted interaction by the connected identity is not in the examined collection',
  );
  assert.deepEqual(
    w.pipeline.examinedWithoutWebmention().map((entry) => [entry.siloItemId, entry.reason]),
    [['private-1', 'not public on the silo']],
  );
  const landing = await fetch(`${base}/admin`, { headers: { cookie } });
  const landingHtml = await landing.text();
  assert.equal(
    landingHtml.includes('not public on the silo'),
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

  const before = asDetail(await getJson(base, `/admin/api/interactions/${interaction.id}`, cookie));
  assert.equal(before.targets.length, 1);
  assert.equal(before.targets[0]?.state, 'failed');
  assert.equal(before.targets[0]?.resendLabel, 'Resend');
  assert.equal(before.targets[0]?.resendable, true);

  const response = await postResend(base, failed.id, cookie);
  assert.equal(response.status, 200);
  assert.equal(response.body['id'], failed.id);
  assert.equal(response.body['state'], 'sent');
  assert.equal(response.body['attempts'], 2);
  assert.equal(response.body['statusCode'], 200);
  assert.equal(response.body['lastReason'], null);
  assert.equal(response.body['lastError'], null);
  assert.equal(response.body['resendable'], true);
  assert.equal(response.body['resendLabel'], 'Re-send anyway');
  assert.equal(response.body['reasonText'], 'the destination accepted it (2xx).');
  assert.equal(response.body['nextAttemptAt'], null);
  assert.equal(JSON.stringify(response.body).includes(ADMIN_TOKEN), false);

  const updated = await w.repo.getTarget(failed.id);
  assert.equal(updated?.state, 'sent');
  assert.equal(updated?.attempts, 2, 'the attempt count keeps counting from the first try');
  assert.equal(updated?.statusCode, 200);
  assert.equal(updated?.lastReason, undefined);
  assert.equal(transport.requests.length, 2, 'the next attempt happened without an edit or a wait');

  const after = asDetail(await getJson(base, `/admin/api/interactions/${interaction.id}`, cookie));
  const afterTarget = after.targets[0];
  assert.ok(afterTarget !== undefined);
  assert.equal(afterTarget.state, 'sent');
  assert.equal(afterTarget.attempts, 2);
  assert.equal(afterTarget.resendLabel, 'Re-send anyway');
  assert.equal(afterTarget.resendable, true);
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

  // The clock has not moved, so the retry time is still in the future.
  const response = await postResend(base, errored.id, cookie);
  assert.equal(response.status, 200);
  assert.equal(response.body['state'], 'sent');
  assert.equal(response.body['attempts'], 2);
  assert.equal(response.body['nextAttemptAt'], null);
  assert.equal(response.body['lastReason'], null);
  assert.equal(response.body['resendLabel'], 'Re-send anyway');

  const updated = await w.repo.getTarget(errored.id);
  assert.equal(updated?.state, 'sent');
  assert.equal(updated?.attempts, 2);
  assert.equal(updated?.nextAttemptAt, undefined);
  assert.equal(transport.requests.length, 2);
  const after = asDetail(await getJson(base, `/admin/api/interactions/${interaction.id}`, cookie));
  assert.equal(after.targets[0]?.state, 'sent');
  assert.equal(after.targets[0]?.resendLabel, 'Re-send anyway');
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

  const detail = asDetail(await getJson(base, `/admin/api/interactions/${interaction.id}`, cookie));
  assert.equal(detail.targets.length, 2);
  const failedResource = detail.targets.find((target) => target.id === failed.id);
  const otherResource = detail.targets.find((target) => target.id === other.id);
  assert.equal(failedResource?.resendable, true);
  assert.equal(failedResource?.resendLabel, 'Resend');
  assert.equal(otherResource?.resendable, false);
  assert.equal(otherResource?.resendLabel, null);

  const response = await postResend(base, failed.id, cookie);
  assert.equal(response.status, 200);
  assert.equal(response.body['state'], 'sent');
  assert.equal(response.body['id'], failed.id);

  assert.equal((await w.repo.getTarget(failed.id))?.state, 'sent');
  assert.deepEqual(await w.repo.getTarget(other.id), otherBefore);
  assert.equal(
    transport.requests.length,
    3,
    'only the resent target is attempted again; the skipped target is left alone',
  );
  const after = asDetail(await getJson(base, `/admin/api/interactions/${interaction.id}`, cookie));
  const afterFailed = after.targets.find((target) => target.id === failed.id);
  const afterOther = after.targets.find((target) => target.id === other.id);
  assert.equal(afterFailed?.state, 'sent');
  assert.equal(afterOther?.state, 'skipped');
  assert.equal(afterOther?.resendable, false);
});

test('a resend request without a valid credential is rejected and changes nothing', async (t) => {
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
  const before = structuredClone(failed);
  const resendsPath = `/admin/api/targets/${encodeURIComponent(failed.id)}/resends`;

  assert.equal((await fetch(`${base}${resendsPath}`, { method: 'POST' })).status, 401);
  const wrongCookie = await fetch(`${base}${resendsPath}`, {
    method: 'POST',
    headers: { cookie: 'luigi_admin=wrong' },
  });
  assert.equal(wrongCookie.status, 401);
  assert.deepEqual(await wrongCookie.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  assert.deepEqual(await w.repo.getTarget(failed.id), before);
  assert.equal(transport.requests.length, 1);

  const unsupportedMethod = await fetch(`${base}${resendsPath}`, { headers: { cookie } });
  assert.equal(unsupportedMethod.status, 404, 'GET on the resends-only path is an unsupported method');
  assert.equal(unsupportedMethod.headers.get('allow'), null);
  const unsupportedBody = (await unsupportedMethod.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(unsupportedBody.statusCode, 404);
  assert.equal(unsupportedBody.error, 'Not Found');
  assert.match(unsupportedBody.message, /^Route GET:\/admin\/api\/targets\//);
  assert.equal(transport.requests.length, 1);

  const legacy = await fetch(`${base}/admin/targets/${encodeURIComponent(failed.id)}/resend`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(legacy.status, 404, 'the old HTML resend form route is gone');
  assert.deepEqual(await w.repo.getTarget(failed.id), before);
  assert.equal(transport.requests.length, 1);

  // The page shells still load, but carry no server-rendered resend form.
  for (const path of ['/admin/own-sites', '/admin/interactions']) {
    const response = await fetch(`${base}${path}`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    for (const tag of ['form', 'button', 'input', 'textarea', 'select']) {
      assert.equal(new RegExp(`<${tag}\\b`, 'i').test(html), false, `${path} carries no ${tag}`);
    }
    assert.equal(html.includes(ADMIN_TOKEN), false, path);
  }
});

test('sent targets allow Re-send anyway while skipped and unsent targets stay non-resendable', async (t) => {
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
  const unsent = await w.repo.createTarget({
    sourcePageId: page.id,
    targetUrl: 'https://own.example/post/unsent',
    state: 'unsent',
    attempts: 0,
  });
  assert.equal(transport.requests.length, 2);

  const detail = asDetail(await getJson(base, `/admin/api/interactions/${interaction.id}`, cookie));
  const sentResource = detail.targets.find((target) => target.id === sent.id);
  const skippedResource = detail.targets.find((target) => target.id === skipped.id);
  const unsentResource = detail.targets.find((target) => target.id === unsent.id);
  assert.equal(sentResource?.state, 'sent');
  assert.equal(sentResource?.resendable, true);
  assert.equal(sentResource?.resendLabel, 'Re-send anyway');
  assert.equal(skippedResource?.resendable, false);
  assert.equal(skippedResource?.resendLabel, null);
  assert.equal(unsentResource?.state, 'unsent');
  assert.equal(unsentResource?.resendable, false);
  assert.equal(unsentResource?.resendLabel, null);

  const sentResponse = await postResend(base, sent.id, cookie);
  assert.equal(sentResponse.status, 200);
  assert.equal(sentResponse.body['state'], 'sent');
  assert.equal(sentResponse.body['id'], sent.id);
  assert.equal(sentResponse.body['attempts'], 2);
  assert.equal(sentResponse.body['resendLabel'], 'Re-send anyway');
  const resent = await w.repo.getTarget(sent.id);
  assert.equal(resent?.state, 'sent');
  assert.equal(resent?.attempts, 2);
  assert.equal(transport.requests.length, 3);

  const refused = await fetch(
    `${base}/admin/api/targets/${encodeURIComponent(skipped.id)}/resends`,
    { method: 'POST', headers: { cookie } },
  );
  assert.equal(refused.status, 409, 'a skipped target stays non-resendable');
  assert.deepEqual(await refused.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: `target ${skipped.id} is skipped; only failed, errored, or sent targets can be resent`,
  });
  assert.deepEqual(await w.repo.getTarget(skipped.id), skippedBefore);

  const refusedUnsent = await fetch(
    `${base}/admin/api/targets/${encodeURIComponent(unsent.id)}/resends`,
    { method: 'POST', headers: { cookie } },
  );
  assert.equal(refusedUnsent.status, 409, 'an unsent target stays non-resendable');
  assert.deepEqual(await refusedUnsent.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: `target ${unsent.id} is unsent; only failed, errored, or sent targets can be resent`,
  });
  assert.equal((await w.repo.getTarget(unsent.id))?.state, 'unsent');
  assert.equal((await w.repo.getTarget(unsent.id))?.attempts, 0);
  assert.equal(transport.requests.length, 3);

  for (const path of ['/admin/own-sites', '/admin/interactions']) {
    const response = await fetch(`${base}${path}`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    for (const tag of ['form', 'button', 'input', 'textarea', 'select']) {
      assert.equal(new RegExp(`<${tag}\\b`, 'i').test(html), false, `${path} carries no ${tag}`);
    }
    assert.equal(html.includes(ADMIN_TOKEN), false, path);
  }
  const accountsResponse = await fetch(`${base}/admin`, { headers: { cookie } });
  assert.equal(accountsResponse.status, 200);
  const accountsHtml = await accountsResponse.text();
  assert.equal(accountsHtml.includes(ADMIN_TOKEN), false, '/admin');
  assert.ok(
    accountsHtml.includes('data-accounts-root'),
    '/admin offers the Accounts client mount',
  );
  assert.ok(
    accountsHtml.includes('/admin/client/accounts.js'),
    '/admin loads the Accounts client module',
  );
  assert.equal(JSON.stringify(detail).includes(ADMIN_TOKEN), false);
});

test('missing interactions and targets return the standard 404 envelope while valid credentials stay required', async (t) => {
  const { base, cookie } = await viewsFixture(t, {
    items: [
      item({
        id: 'present-1',
        classified: 'like-of',
        links: [link('https://own.example/post/present')],
      }),
    ],
  });

  const missingInteraction = await fetch(`${base}/admin/api/interactions/no-such-interaction`, {
    headers: { cookie },
  });
  assert.equal(missingInteraction.status, 404);
  assert.match(missingInteraction.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await missingInteraction.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such interaction: no-such-interaction',
  });

  const missingTarget = await fetch(`${base}/admin/api/targets/no-such-target/resends`, {
    method: 'POST',
    headers: { cookie },
  });
  assert.equal(missingTarget.status, 404);
  assert.match(missingTarget.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await missingTarget.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such target: no-such-target',
  });

  const unauthenticatedDetail = await fetch(`${base}/admin/api/interactions/no-such-interaction`);
  assert.equal(unauthenticatedDetail.status, 401);
  const unauthenticatedResend = await fetch(`${base}/admin/api/targets/no-such-target/resends`, {
    method: 'POST',
  });
  assert.equal(unauthenticatedResend.status, 401);
  assert.deepEqual(await unauthenticatedResend.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const missingDetailShell = await fetch(`${base}/admin/interactions/no-such-interaction`, {
    headers: { cookie },
  });
  assert.equal(missingDetailShell.status, 200, 'the detail shell loads; the client reads the API 404');
  assert.match(await missingDetailShell.text(), /data-interaction-detail-root/);
});
