import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type { OutcomeScript } from '../fixtures/test-doubles.ts';
import { item, link, walkthrough } from '../fixtures/harness.ts';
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

function elementWithAttributes(
  html: string,
  tagName: string,
  attributes: Readonly<Record<string, string>>,
): HtmlElement | undefined {
  return elementsOf(html).find(
    (element) =>
      element.tagName === tagName &&
      Object.entries(attributes).every(([name, value]) => attributeOf(element, name) === value),
  );
}

function interactionRow(html: string, interactionId: string): HtmlElement {
  const found = elementWithAttributes(html, 'tr', {
    class: 'interaction',
    'data-interaction-id': interactionId,
  });
  assert.ok(found !== undefined, `the interaction row for ${interactionId} is rendered`);
  return found;
}

function targetRow(html: string, targetId: string): HtmlElement {
  const found = elementWithAttributes(html, 'tr', {
    class: 'target',
    'data-target-id': targetId,
  });
  assert.ok(found !== undefined, `the target row for ${targetId} is rendered`);
  return found;
}

function hasElement(html: string, tagName: string, attributes: Readonly<Record<string, string>>): boolean {
  return elementWithAttributes(html, tagName, attributes) !== undefined;
}

function cellText(row: HtmlElement, className: string): string {
  const cell = descendantElements(row).find(
    (element) => element.tagName === 'td' && hasClass(element, className),
  );
  assert.ok(cell !== undefined, `the row has a ${className} cell`);
  return textOf(cell).replace(/\s+/g, ' ').trim();
}

function resendForms(html: string): HtmlElement[] {
  return elementsOfTag(html, 'form').filter((form) => hasClass(form, 'resend'));
}

function formAction(form: HtmlElement): string {
  const action = attributeOf(form, 'action');
  assert.ok(action !== undefined, 'the resend form carries an action');
  return action;
}

function formButtonLabel(form: HtmlElement): string {
  const button = descendantElements(form).find((element) => element.tagName === 'button');
  assert.ok(button !== undefined, 'the resend form carries a submit button');
  return textOf(button).trim();
}

function codeTexts(element: HtmlElement): string[] {
  return descendantElements(element)
    .filter((child) => child.tagName === 'code')
    .map((child) => textOf(child).trim());
}

function paragraphText(row: HtmlElement, className: string): string | undefined {
  const paragraph = descendantElements(row).find(
    (element) => element.tagName === 'p' && hasClass(element, className),
  );
  return paragraph === undefined ? undefined : textOf(paragraph).replace(/\s+/g, ' ').trim();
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
      hasElement(list, 'a', { href: `/admin/interactions/${interaction.id}` }),
      'the interaction list links to each interaction view',
    );
  }
  const landing = await getHtml(base, '/admin', cookie);
  assert.equal(
    hasElement(landing, 'a', { href: `/admin/interactions/${rejected.id}` }),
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

  const rejectedHtml = await getHtml(base, `/admin/interactions/${rejected.id}`, cookie);
  const rejectedRow = targetRow(rejectedHtml, rejectedTarget.id);
  assert.equal(cellText(rejectedRow, 'target-url'), 'https://own.example/post/rejected');
  assert.equal(cellText(rejectedRow, 'state'), 'failed');
  assert.equal(cellText(rejectedRow, 'attempts'), '1');
  assert.ok(codeTexts(rejectedRow).includes('client-error'));
  assert.ok(codeTexts(rejectedRow).includes('https://own.example/webmention'));
  assert.equal(cellText(rejectedRow, 'status-code'), '404');
  assert.equal(cellText(rejectedRow, 'endpoint'), 'https://own.example/webmention');
  assert.match(paragraphText(rejectedRow, 'reason-text') ?? '', /the destination rejected it/i);
  assert.equal(paragraphText(rejectedRow, 'last-error'), 'the endpoint answered 404');
  const targetTable = elementsWithClass(rejectedHtml, 'targets')[0];
  assert.ok(targetTable !== undefined, 'the detail page has the targets table');
  assert.deepEqual(
    descendantElements(targetTable)
      .filter((element) => element.tagName === 'th')
      .map((element) => textOf(element).trim()),
    ['Target', 'State', 'Attempts', 'Last reason or error', 'Status code', 'Endpoint', 'Last attempt', 'Next attempt', 'Resend'],
    'the target table keeps its accessible column labels',
  );

  const temporaryHtml = await getHtml(base, `/admin/interactions/${temporary.id}`, cookie);
  const temporaryRow = targetRow(temporaryHtml, temporaryTarget.id);
  assert.equal(cellText(temporaryRow, 'target-url'), 'https://own.example/post/temporary');
  assert.equal(cellText(temporaryRow, 'state'), 'error');
  assert.equal(cellText(temporaryRow, 'attempts'), '1');
  assert.ok(codeTexts(temporaryRow).includes('server-error'));
  assert.ok(codeTexts(temporaryRow).includes('https://own.example/webmention'));
  assert.equal(cellText(temporaryRow, 'status-code'), '503');
  assert.match(paragraphText(temporaryRow, 'reason-text') ?? '', /the destination was temporarily unreachable/i);
  assert.equal(paragraphText(temporaryRow, 'last-error'), 'the endpoint answered 503');

  const noEndpointHtml = await getHtml(base, `/admin/interactions/${noEndpoint.id}`, cookie);
  const noEndpointRow = targetRow(noEndpointHtml, noEndpointTarget.id);
  assert.equal(cellText(noEndpointRow, 'target-url'), 'https://own.example/post/no-endpoint');
  assert.equal(cellText(noEndpointRow, 'state'), 'skipped');
  assert.ok(codeTexts(noEndpointRow).includes('no-endpoint'));
  assert.match(paragraphText(noEndpointRow, 'reason-text') ?? '', /no Webmention endpoint was found/i);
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
  const detailText = textOf(elementsOfTag(detail, 'main')[0] as HtmlElement);
  assert.ok(detailText.includes('No source page has been minted for this item.'));
  assert.ok(detailText.includes('No own-site target yet; no source page has been created.'));
  assert.equal(detailText.includes('produced no Webmention'), false);
  assert.equal(detailText.includes('no target matched the configured own sites'), false);
  assert.ok(detailText.includes('https://friend.example/post/1'), 'the reported links are shown');
  assert.equal(elementsOfTag(detail, 'form').length, 0, 'a page-less detail offers no resend control');

  const list = await getHtml(base, '/admin/interactions', cookie);
  const listText = textOf(elementsOfTag(list, 'main')[0] as HtmlElement);
  assert.match(listText, /produced no Webmention/i);
  const examinedRow = elementWithAttributes(list, 'tr', {
    class: 'examined-item',
    'data-silo-item-id': 'private-1',
  });
  assert.ok(examinedRow !== undefined, 'the examined window lists the refused observation');
  const examinedText = textOf(examinedRow).replace(/\s+/g, ' ').trim();
  assert.ok(examinedText.includes('not public on the silo'), 'the list explains the non-public refusal');
  assert.equal(listText.includes("the user's own action"), false);
  assert.equal(
    elementWithAttributes(list, 'tr', {
      class: 'examined-item',
      'data-silo-item-id': 'connected-like-1',
    }) !== undefined,
    false,
    'an admitted interaction by the connected identity is not in the examined window',
  );
  assert.ok(
    listText.includes('connected-like-1'),
    'its recorded interaction row is listed',
  );
  assert.equal(
    elementWithAttributes(list, 'tr', {
      class: 'interaction',
      'data-interaction-id': outside.id,
    }) !== undefined,
    false,
    'the default Interactions view omits the targetless interaction',
  );
  const all = await getHtml(base, '/admin/interactions?scope=all', cookie);
  assert.ok(
    elementsOfTag(all, 'h2').some(
      (heading) => textOf(heading).trim() === 'Examined without a Webmention',
    ),
  );
  assert.ok(textOf(elementsOfTag(all, 'main')[0] as HtmlElement).includes('not public on the silo'));
  assert.ok(
    elementWithAttributes(all, 'tr', {
      class: 'examined-item',
      'data-silo-item-id': 'private-1',
    }) !== undefined,
  );
  assert.ok(
    elementWithAttributes(all, 'tr', {
      class: 'interaction',
      'data-interaction-id': outside.id,
    }) !== undefined,
    'the all-interactions view lists the targetless interaction',
  );
  assert.ok(
    cellText(interactionRow(all, outside.id), 'outcome').includes(
      'No own-site target yet; no source page has been created.',
    ),
    'the targetless interaction keeps the waiting wording in its Outcome cell',
  );
  assert.deepEqual(
    w.pipeline.examinedWithoutWebmention().map((entry) => [entry.siloItemId, entry.reason]),
    [['private-1', 'not public on the silo']],
  );
  const landing = await getHtml(base, '/admin', cookie);
  assert.equal(
    textOf(elementsOfTag(landing, 'main')[0] as HtmlElement).includes('not public on the silo'),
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
  const forms = resendForms(detail);
  assert.equal(forms.length, 1, 'the failed target renders one resend form');
  assert.equal(attributeOf(forms[0] as HtmlElement, 'method')?.toLowerCase(), 'post');
  assert.equal(formButtonLabel(forms[0] as HtmlElement), 'Resend');
  const action = formAction(forms[0] as HtmlElement);
  assert.equal(action.startsWith('/admin/targets/'), true);
  assert.equal(action.includes(ADMIN_TOKEN), false, 'the form action carries no token');
  assert.equal(elementsOfTag(detail, 'input').length, 0);
  assert.equal(elementsOfTag(detail, 'textarea').length, 0);
  assert.equal(elementsOfTag(detail, 'select').length, 0);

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
  const afterRow = targetRow(after, failed.id);
  assert.equal(cellText(afterRow, 'state'), 'sent');
  assert.equal(cellText(afterRow, 'attempts'), '2');
  const afterForm = resendForms(after)[0];
  assert.ok(afterForm !== undefined);
  assert.equal(formAction(afterForm), action);
  assert.equal(formButtonLabel(afterForm), 'Re-send anyway');
  assert.ok(
    hasElement(after, 'form', {
      class: 'resend',
      method: 'post',
      action: `/admin/targets/${encodeURIComponent(failed.id)}/resend`,
    }),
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
  const action = formAction(resendForms(detail)[0] as HtmlElement);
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
  const after = await getHtml(base, `/admin/interactions/${interaction.id}`, cookie);
  assert.equal(cellText(targetRow(after, errored.id), 'state'), 'sent');
  assert.equal(formButtonLabel(resendForms(after)[0] as HtmlElement), 'Re-send anyway');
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
  const forms = resendForms(detail);
  assert.equal(forms.length, 1, 'only the failed target offers a resend form');
  assert.ok(formAction(forms[0] as HtmlElement).includes(encodeURIComponent(failed.id)));

  const response = await fetch(`${base}${formAction(forms[0] as HtmlElement)}`, {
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
  const action = formAction(resendForms(detail)[0] as HtmlElement);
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
  const unsupportedMethod = await fetch(`${base}${action}`);
  assert.equal(
    unsupportedMethod.status,
    404,
    'GET on the resend-only path is an unsupported method and answers Fastify 404',
  );
  assert.equal(unsupportedMethod.headers.get('allow'), null, 'the old Allow header is gone');
  const unsupportedBody = (await unsupportedMethod.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(unsupportedBody.statusCode, 404);
  assert.equal(unsupportedBody.error, 'Not Found');
  assert.match(unsupportedBody.message, /^Route GET:\/admin\/targets\//);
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
  const sentForm = resendForms(detail)[0];
  assert.ok(sentForm !== undefined);
  assert.equal(formAction(sentForm), `/admin/targets/${encodeURIComponent(sent.id)}/resend`);
  assert.equal(formButtonLabel(sentForm), 'Re-send anyway');
  assert.ok(
    hasElement(detail, 'form', {
      class: 'resend',
      method: 'post',
      action: `/admin/targets/${encodeURIComponent(sent.id)}/resend`,
    }),
    'a sent target has a separately labelled Re-send anyway form',
  );
  const skippedRow = targetRow(detail, skipped.id);
  assert.equal(
    descendantElements(skippedRow).some(
      (element) => element.tagName === 'form' || element.tagName === 'button',
    ),
    false,
    'a skipped target shows no resend control',
  );
  assert.equal(
    descendantElements(skippedRow).some(
      (element) => (attributeOf(element, 'action') ?? '').includes('/resend'),
    ),
    false,
    'a skipped target shows no resend action',
  );
  assert.equal(cellText(skippedRow, 'resend'), 'not resendable');
  assert.equal(resendForms(detail).length, 1, 'only the sent target offers a resend form');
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
  assert.deepEqual(await refused.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: `target ${skipped.id} is skipped; only failed, errored, or sent targets can be resent`,
  });
  assert.deepEqual(await w.repo.getTarget(skipped.id), skippedBefore);
  assert.equal(transport.requests.length, 3);
  const unsupported = await fetch(`${base}/admin/targets/${encodeURIComponent(sent.id)}/resend`, {
    headers: { cookie },
  });
  assert.equal(unsupported.status, 404);
  assert.equal(unsupported.headers.get('allow'), null);
  const unsupportedBody = (await unsupported.json()) as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(unsupportedBody.statusCode, 404);
  assert.equal(unsupportedBody.error, 'Not Found');
  assert.match(unsupportedBody.message, /^Route GET:/);

  for (const path of ['/admin/own-sites', '/admin/interactions']) {
    const html = await getHtml(base, path, cookie);
    for (const tag of ['form', 'button', 'input', 'textarea', 'select']) {
      assert.equal(elementsOfTag(html, tag).length, 0, `${path} carries no ${tag}`);
    }
    assert.equal(html.includes(ADMIN_TOKEN), false, path);
  }
  for (const element of elementsOf(detail)) {
    for (const name of ['href', 'action']) {
      const value = attributeOf(element, name);
      if (value === undefined) continue;
      assert.equal(value.includes(ADMIN_TOKEN), false);
      assert.equal(decodeURIComponent(value).includes(ADMIN_TOKEN), false);
    }
  }
  const accountsHtml = await getHtml(base, '/admin', cookie);
  assert.equal(accountsHtml.includes(ADMIN_TOKEN), false, '/admin');
  assert.ok(
    accountsHtml.includes('data-accounts-root'),
    '/admin offers the Accounts client mount',
  );
  assert.ok(
    accountsHtml.includes('/admin/client/accounts.js'),
    '/admin loads the Accounts client module',
  );
  for (const attribute of detail.matchAll(/\b(?:href|action)\s*=\s*"([^"]*)"/gi)) {
    const value = attribute[1] ?? '';
    assert.equal(value.includes(ADMIN_TOKEN), false);
    assert.equal(decodeURIComponent(value).includes(ADMIN_TOKEN), false);
  }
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

  const missingInteraction = await fetch(`${base}/admin/interactions/no-such-interaction`, {
    headers: { cookie },
  });
  assert.equal(missingInteraction.status, 404);
  assert.match(missingInteraction.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await missingInteraction.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such interaction: no-such-interaction',
  });

  const missingTarget = await fetch(`${base}/admin/targets/no-such-target/resend`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(missingTarget.status, 404);
  assert.match(missingTarget.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await missingTarget.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such target: no-such-target',
  });

  const unauthenticatedDetail = await fetch(`${base}/admin/interactions/no-such-interaction`);
  assert.equal(unauthenticatedDetail.status, 401);
  const unauthenticatedResend = await fetch(`${base}/admin/targets/no-such-target/resend`, {
    method: 'POST',
    redirect: 'manual',
  });
  assert.equal(unauthenticatedResend.status, 401);
  assert.deepEqual(await unauthenticatedResend.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
});
