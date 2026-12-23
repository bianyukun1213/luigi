import { test } from 'node:test';
import assert from 'node:assert/strict';

import { inspectAvatarImage } from '../../src/core/avatar.ts';
import type { TelegramChat, TelegramUser } from '../../src/extensions/telegram.ts';
import {
  authHeaders,
  runCliResult,
  runningService,
} from '../support/harness/running-service.ts';
import type { RunningProcess } from '../support/harness/running-service.ts';
import { startFakeTelegramBotApi } from '../support/doubles/fake-telegram-bot-api.ts';
import type { FakeTelegramBotApi } from '../support/doubles/fake-telegram-bot-api.ts';
import {
  directCommentOnPost,
  telegramChannelFixture,
  telegramEntitiesFor,
} from '../support/harness/telegram-acceptance.ts';
import { pngBytes } from '../support/fixtures/avatar-images.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';
import {
  FakeClock,
  ScriptedTransport,
  erroredOutcome,
  sentOutcome,
  settle,
} from '../support/doubles/test-doubles.ts';

/**
 * Ticket 89 at the running-service seam: `extensions.<id>.enabled` decides the
 * startup registry, and registry membership decides every extension surface.
 * A disabled extension contributes no admin page, route, client module or CLI
 * command, performs no silo work, keeps every stored record and blocklist
 * entry, while core work continues. A later enabled start resumes the retained
 * state and reaches overdue accounts immediately.
 */

const BOT_TOKEN = '123456:TICKET-89-BOT-TOKEN';
const OWN_POST_URL = 'https://own.example/post/1';
const OWN_COMMENT_URL = 'https://own.example/notes/1';
const COMMAND_MESSAGES = {
  ...REQUIRED_COMMAND_MESSAGES,
  zh: REQUIRED_COMMAND_MESSAGES.default,
};

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function adminUrl(started: RunningProcess, path: string): string {
  return `${started.base}${started.adminRoot}${path}`;
}

async function adminCall(
  started: RunningProcess,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { ...authHeaders() };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return fetch(adminUrl(started, path), init);
}

async function adminJson<T>(
  started: RunningProcess,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly json: T; readonly text: string }> {
  const response = await adminCall(started, method, path, body);
  const text = await response.text();
  let json: T;
  try {
    json = JSON.parse(text) as T;
  } catch {
    json = undefined as T;
  }
  return { status: response.status, json, text };
}

/** Route fake Bot API traffic to its loopback server and fail other fetches fast. */
function fetchFor(api: FakeTelegramBotApi): typeof globalThis.fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(api.origin)) return globalThis.fetch(input, init);
    return new Response('<html><body>Not found</body></html>', {
      status: 404,
      headers: { 'content-type': 'text/html' },
    });
  };
}

test('disabled extensions start without their settings and contribute no extension API, admin page, CLI command or silo work', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningService(t, {
    prefix: 'luigi-enabled-disabled-',
    dormant: true,
    service: { fetch: fetchFor(api) },
  });
  const extensions = {
    mastodon: { enabled: false, instanceUrl: 'https://mastodon.example', clientId: 'id' },
    'mastodon-work': { enabled: false, instanceUrl: 'https://work.example', clientId: 'id' },
    telegram: { enabled: false, apiBaseUrl: api.origin },
  };
  const started = await running.start({
    configuredRegistry: true,
    config: { extensions },
    service: { clock: new FakeClock('2026-01-01T00:00:00.000Z') },
  });
  await settle();
  assert.equal(api.calls.length, 0, 'disabled Telegram performs no registration or polling work at startup');

  const listed = await adminJson<{ readonly items: readonly { readonly id: string }[] }>(
    started,
    'GET',
    '/api/extensions',
  );
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.items, [], 'the disabled extensions are absent from /api/extensions');
  for (const id of ['mastodon', 'mastodon-work', 'telegram']) {
    const item = await adminJson<{ readonly message: string }>(
      started,
      'GET',
      `/api/extensions/${id}`,
    );
    assert.equal(item.status, 404, `${id} answers as an unknown extension`);
  }

  const connectTelegram = await adminJson<{ readonly message: string }>(
    started,
    'POST',
    '/api/silo-accounts',
    { extensionId: 'telegram', credential: BOT_TOKEN },
  );
  assert.equal(connectTelegram.status, 404);
  assert.match(connectTelegram.json.message, /no extension registered: telegram/);
  const connectAlias = await adminJson<{ readonly message: string }>(
    started,
    'POST',
    '/api/silo-accounts',
    { extensionId: 'mastodon-work', credential: 'credential' },
  );
  assert.equal(connectAlias.status, 404);
  const flow = await adminJson<{ readonly message: string }>(
    started,
    'POST',
    '/api/authorization-flows',
    { extensionId: 'mastodon-work' },
  );
  assert.equal(flow.status, 404, 'a disabled redirect extension has no OAuth entry point');

  for (const path of [
    '/telegram/history-import',
    '/telegram/client/history-import.js',
    '/api/telegram/imports/missing',
  ]) {
    const absent = await adminCall(started, 'GET', path);
    assert.equal(absent.status, 404, `${path} is not a registered extension surface`);
  }
  const adminPage = await adminCall(started, 'GET', '');
  assert.equal(adminPage.status, 200);
  const adminHtml = await adminPage.text();
  assert.equal(adminHtml.includes('History import'), false);
  assert.equal(adminHtml.includes('telegram/history-import'), false);
  assert.match(adminHtml, /Accounts/);
  for (const path of [
    '/interactions',
    '/authors',
    '/blocklist',
    '/mappings',
    '/tasks',
    '/own-sites',
  ]) {
    const page = await adminCall(started, 'GET', path);
    assert.equal(page.status, 200, `core admin page ${path} keeps rendering`);
  }

  const help = await runCliResult(['--help', '--config', started.configPath], started.directory);
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /^\s+blocklist\s+manage the account blocklist$/m);
  assert.doesNotMatch(help.stdout, /^\s+telegram\b/m);
  assert.equal(help.stdout.includes('extension commands could not be listed'), false);
  const unknown = await runCliResult(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', started.configPath],
    started.directory,
  );
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, '');
  assert.equal(unknown.stderr, "error: unknown command 'telegram'\n");

  await settle();
  assert.equal(api.calls.length, 0, 'no surface or request started work for the disabled extension');
});

test('a disabled Telegram preserves all stored records and blocklist entries, keeps core work running, and re-enables over the same data directory', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const transport = new ScriptedTransport((_request, attempt) =>
    attempt <= 2 ? erroredOutcome('server-error') : sentOutcome(),
  );
  const running = runningService(t, {
    prefix: 'luigi-enabled-lifecycle-',
    dormant: true,
    service: { fetch: fetchFor(api), transport },
  });
  const enabledExtensions = {
    mastodon: { enabled: false },
    telegram: {
      enabled: true,
      apiBaseUrl: api.origin,
      commandMessages: COMMAND_MESSAGES,
    },
  };
  const disabledExtensions = {
    mastodon: { enabled: false },
    telegram: { enabled: false, apiBaseUrl: api.origin },
  };
  const T0 = new Date('2026-01-01T00:00:00.000Z');
  const T1 = new Date(T0.getTime() + 24 * 60 * 60 * 1_000);
  const T2 = new Date(T1.getTime() + 60 * 60 * 1_000);

  // --- enabled start: connect, register menus, record one comment and target ---
  const first = await running.start({
    configuredRegistry: true,
    config: { extensions: enabledExtensions },
    service: { clock: new FakeClock(T0) },
  });
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: BOT_TOKEN,
  });
  assert.equal(api.menuCalls.length, 2, 'connect registers the default and zh command menus');
  const ledgerBefore = await first.service.repository.listRegistrationLedgerEntries({
    extensionId: 'telegram',
  });
  assert.deepEqual(
    ledgerBefore.map((entry) => entry.registrationKey),
    ['zh'],
    'only the dedicated menu language is recorded in the durable ledger',
  );

  const channel: TelegramChat = {
    id: -1001111,
    type: 'channel',
    title: 'Channel',
    username: 'channel',
  };
  const group: TelegramChat = { id: -1002222, type: 'supergroup', title: 'Group' };
  const fixture = telegramChannelFixture({ channel, group, ownUrl: OWN_POST_URL });
  const bob: TelegramUser = { id: 501, is_bot: false, first_name: 'Bob', username: 'bob' };
  const commentText = `Thanks! My notes are at ${OWN_COMMENT_URL}`;
  const comment = directCommentOnPost(fixture, 501, bob, commentText, {
    entities: telegramEntitiesFor(commentText, OWN_COMMENT_URL),
  });
  api.push({ channel_post: fixture.post });
  api.push({ message: comment });
  const report = await first.service.scheduler.tick(T0);
  assert.deepEqual(
    report.runs.map((run) => [run.siloAccountId, run.outcome]),
    [[account.id, 'new-interactions']],
  );

  const repo = first.service.repository;
  const accountBefore = await repo.getSiloAccount(account.id);
  assert.ok(accountBefore !== undefined);
  assert.ok(accountBefore.nextPollAt !== undefined);
  assert.ok(
    accountBefore.nextPollAt.getTime() < T1.getTime(),
    'the persisted next poll time is overdue by the disabled start',
  );
  const interactionsBefore = await repo.listInteractions(account.id);
  assert.equal(
    interactionsBefore.length,
    1,
    JSON.stringify(
      interactionsBefore.map((entry) => ({
        id: entry.id,
        type: entry.type,
        body: entry.body,
        siloItemId: entry.siloItemId,
      })),
    ),
  );
  const interaction = interactionsBefore[0];
  assert.ok(interaction !== undefined);
  const authorsBefore = await repo.listAuthors();
  const author = authorsBefore.find((entry) => entry.extensionId === 'telegram');
  assert.ok(author !== undefined, 'the comment author is recorded');
  const pageBefore = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(pageBefore !== undefined, 'the interaction has a source page');
  const targetsBefore = await repo.listTargets(pageBefore.id);
  assert.ok(targetsBefore.length > 0, 'the interaction has own-site targets');
  for (const target of targetsBefore) {
    assert.notEqual(target.state, 'sent', 'the first Webmention attempt failed and stays pending');
  }

  const imageInspection = inspectAvatarImage(pngBytes(31));
  assert.ok(imageInspection.ok);
  const image = pngBytes(31);
  const pendingJob = await repo.replaceAvatarJob({
    authorId: author.id,
    mode: 'upload',
    bytes: image,
    mediaType: imageInspection.avatar.mediaType,
    contentHash: imageInspection.avatar.contentHash,
    snapshotVersion: author.avatarVersion,
    nextAttemptAt: T0,
  });

  const addBob = await adminCall(first, 'POST', '/api/blocklist-entries', {
    scope: 'telegram:*',
    authorIdentity: 'telegram:private:501',
  });
  assert.equal(addBob.status, 201);
  const addCarol = await adminCall(first, 'POST', '/api/blocklist-entries', {
    scope: 'telegram:*',
    authorIdentity: 'telegram:private:503',
  });
  assert.equal(addCarol.status, 201);
  const sourceUrl = `${first.base}/i/${pageBefore.opaqueId}`;
  assert.equal((await fetch(sourceUrl)).status, 200, 'the source page is served while enabled');

  await first.service.stop();

  // --- disabled start: no silo work, no extension surface, records and core work intact ---
  const callsBeforeDisabled = api.calls.length;
  const menuCallsBeforeDisabled = api.menuCalls.length;
  const second = await running.start({
    configuredRegistry: true,
    config: { extensions: disabledExtensions },
    service: { clock: new FakeClock(T1) },
  });
  const repo2 = second.service.repository;
  await waitFor(
    async () => {
      for (const target of targetsBefore) {
        if ((await repo2.getTarget(target.id))?.state !== 'sent') return false;
      }
      return true;
    },
    'the recorded Webmention targets to be delivered while Telegram is disabled',
  );
  await settle();
  assert.equal(api.calls.length, callsBeforeDisabled, 'the disabled start makes no Telegram API call');
  assert.equal(api.menuCalls.length, menuCallsBeforeDisabled, 'no menu cleanup is sent while disabled');
  const forcedTick = await second.service.scheduler.tick(T1, { force: true });
  assert.deepEqual(forcedTick.runs, [], 'a forced poll run skips the disabled extension account');
  assert.equal(forcedTick.nextDueAt, undefined);
  assert.equal(api.calls.length, callsBeforeDisabled, 'the forced run makes no silo request');

  assert.deepEqual(
    await repo2.getSiloAccount(account.id),
    accountBefore,
    'the account, credential, cursor and overdue nextPollAt are retained unchanged',
  );
  assert.deepEqual(await repo2.listInteractions(account.id), interactionsBefore);
  assert.deepEqual(await repo2.listAuthors(), authorsBefore);
  assert.deepEqual(await repo2.findSourcePageByInteraction(interaction.id), pageBefore);
  assert.deepEqual(
    await repo2.listRegistrationLedgerEntries({ extensionId: 'telegram' }),
    ledgerBefore,
    'registration ledger rows are retained',
  );
  assert.deepEqual(
    await repo2.getAvatarJob(author.id),
    pendingJob,
    'the pending avatar job is preserved by the disabled worker',
  );
  for (const target of targetsBefore) {
    const deliveredTarget = await repo2.getTarget(target.id);
    assert.equal(deliveredTarget?.state, 'sent', 'core Webmention delivery continues while disabled');
    assert.equal(deliveredTarget?.targetUrl, target.targetUrl);
  }
  await waitFor(
    async () => {
      const mappings = await adminJson<{ readonly lastDiscoveryAt: string | null }>(
        second,
        'GET',
        '/api/syndication-mappings',
      );
      return mappings.status === 200 && mappings.json.lastDiscoveryAt !== null;
    },
    'own-site discovery to record a run while the extension is disabled',
  );
  const discovery = await adminJson<{ readonly lastDiscoveryAt: string | null }>(
    second,
    'GET',
    '/api/syndication-mappings',
  );
  assert.equal(discovery.json.lastDiscoveryAt, T1.toISOString());
  const servedWhileDisabled = await fetch(`${second.base}/i/${pageBefore.opaqueId}`);
  assert.equal(servedWhileDisabled.status, 200, 'stored source pages stay served while disabled');
  assert.ok((await servedWhileDisabled.text()).includes(commentText));

  const disabledExtensionsView = await adminJson<{ readonly items: readonly unknown[] }>(
    second,
    'GET',
    '/api/extensions',
  );
  assert.equal(disabledExtensionsView.status, 200);
  assert.deepEqual(disabledExtensionsView.json.items, []);

  const accountsList = await adminJson<{ readonly items: readonly { readonly id: string }[] }>(
    second,
    'GET',
    '/api/silo-accounts',
  );
  assert.equal(accountsList.status, 200);
  assert.ok(accountsList.json.items.some((entry) => entry.id === account.id));
  const accountResource = await adminCall(second, 'GET', `/api/silo-accounts/${account.id}`);
  assert.equal(accountResource.status, 200);
  const authorsList = await adminJson<{ readonly items: readonly { readonly id: string }[] }>(
    second,
    'GET',
    '/api/authors',
  );
  assert.equal(authorsList.status, 200);
  assert.ok(authorsList.json.items.some((entry) => entry.id === author.id));
  const interactionsList = await adminJson<{
    readonly items: readonly { readonly id: string }[];
  }>(second, 'GET', '/api/interactions?scope=all');
  assert.equal(interactionsList.status, 200);
  assert.ok(interactionsList.json.items.some((entry) => entry.id === interaction.id));
  const interactionResource = await adminCall(second, 'GET', `/api/interactions/${interaction.id}`);
  assert.equal(interactionResource.status, 200);
  const tasks = await adminJson<{ readonly items: readonly { readonly id: string }[] }>(
    second,
    'GET',
    '/api/tasks',
  );
  assert.equal(tasks.status, 200);
  assert.deepEqual(
    tasks.json.items.map((task) => task.id).sort(),
    ['author-refresh', 'avatars', 'delivery', 'discovery', 'poll'],
    'the core scheduled tasks keep running while an extension is disabled',
  );

  const listedBlocklist = await adminJson<{
    readonly items: readonly { readonly authorIdentity: string }[];
  }>(second, 'GET', `/api/blocklist-entries?scope=${encodeURIComponent('telegram:*')}`);
  assert.equal(listedBlocklist.status, 200, 'existing blocklist entries stay listed through the API');
  assert.deepEqual(
    listedBlocklist.json.items.map((entry) => entry.authorIdentity),
    ['telegram:private:501', 'telegram:private:503'],
  );
  assert.equal(
    await second.service.pipeline.blocklist.isAccountDisabled('telegram', 'telegram:private:501'),
    true,
    'an existing blocklist entry stays effective for existing data',
  );
  const removeCarol = await adminCall(
    second,
    'DELETE',
    `/api/blocklist-entries/telegram/*/${encodeURIComponent('telegram:private:503')}`,
  );
  assert.equal(removeCarol.status, 204, 'an existing blocklist entry stays removable while disabled');
  const remainingBlocklist = await adminJson<{
    readonly items: readonly { readonly authorIdentity: string }[];
  }>(second, 'GET', `/api/blocklist-entries?scope=${encodeURIComponent('telegram:*')}`);
  assert.equal(remainingBlocklist.status, 200);
  assert.deepEqual(
    remainingBlocklist.json.items.map((entry) => entry.authorIdentity),
    ['telegram:private:501'],
  );
  const refusedAdd = await adminJson<{ readonly message: string }>(
    second,
    'POST',
    '/api/blocklist-entries',
    { scope: 'telegram:*', authorIdentity: 'telegram:private:504' },
  );
  assert.equal(refusedAdd.status, 400, 'adding a new entry for a disabled extension is refused');
  assert.match(refusedAdd.json.message, /no extension registered: telegram/);

  const connectWhileDisabled = await adminJson<{ readonly message: string }>(
    second,
    'POST',
    '/api/silo-accounts',
    { extensionId: 'telegram', credential: BOT_TOKEN },
  );
  assert.equal(connectWhileDisabled.status, 404);
  const refusedRefresh = await adminJson<{
    readonly ok: boolean;
    readonly reason?: string;
  }>(second, 'POST', `/api/authors/${author.id}/refreshes`, {});
  assert.equal(refusedRefresh.status, 200);
  assert.equal(refusedRefresh.json.ok, false, 'manual author refresh is refused while disabled');
  assert.match(refusedRefresh.json.reason ?? '', /no extension registered: telegram/);

  const disabledPage = await adminCall(second, 'GET', '/telegram/history-import');
  assert.equal(disabledPage.status, 404);
  const disabledImport = await adminCall(second, 'GET', '/api/telegram/imports/missing');
  assert.equal(disabledImport.status, 404);
  assert.equal((await disabledImport.text()).includes('no such telegram import'), false);
  const disabledAdmin = await adminCall(second, 'GET', '');
  assert.equal(disabledAdmin.status, 200);
  assert.equal((await disabledAdmin.text()).includes('History import'), false);

  const disabledHelp = await runCliResult(['--help', '--config', second.configPath], second.directory);
  assert.equal(disabledHelp.code, 0, disabledHelp.stderr);
  assert.doesNotMatch(disabledHelp.stdout, /^\s+telegram\b/m);
  const disabledCli = await runCliResult(
    ['telegram', 'import', 'bundle.zip', '--yes', '--config', second.configPath],
    second.directory,
  );
  assert.equal(disabledCli.code, 1);
  assert.equal(disabledCli.stderr, "error: unknown command 'telegram'\n");

  await second.service.stop();

  // --- enabled restart: overdue poll is due immediately, menus reconcile, surfaces return ---
  const callsBeforeEnabled = api.calls.length;
  const menuCallsBeforeEnabled = api.menuCalls.length;
  const third = await running.start({
    configuredRegistry: true,
    config: { extensions: enabledExtensions },
    service: { clock: new FakeClock(T2) },
  });
  const repo3 = third.service.repository;
  await waitFor(
    async () => (await repo3.getSiloAccount(account.id))?.lastPolledAt?.getTime() === T2.getTime(),
    'the re-enabled scheduler to poll the overdue account immediately',
  );
  const accountAfter = await repo3.getSiloAccount(account.id);
  assert.ok(accountAfter !== undefined);
  assert.ok(
    accountAfter.nextPollAt !== undefined && accountAfter.nextPollAt.getTime() > T2.getTime(),
    'the polled account is rescheduled after the re-enabled start',
  );
  assert.ok(
    api.calls.slice(callsBeforeEnabled).some((call) => call.method === 'getUpdates'),
    're-enabling reaches the silo for the overdue poll',
  );
  assert.ok(
    api.menuCalls.length > menuCallsBeforeEnabled &&
      api.menuCalls
        .slice(menuCallsBeforeEnabled)
        .some((call) => call.method === 'setMyCommands'),
    'registrations reconcile from the retained ledger on the enabled start',
  );
  assert.equal(
    api.menuCalls.slice(menuCallsBeforeEnabled).some((call) => call.method === 'deleteMyCommands'),
    false,
    'reconciling keeps the still-desired menus',
  );
  assert.deepEqual(
    (await repo3.listRegistrationLedgerEntries({ extensionId: 'telegram' })).map(
      (entry) => entry.registrationKey,
    ),
    ['zh'],
  );
  assert.deepEqual(await repo3.listInteractions(account.id), interactionsBefore);
  assert.ok(
    (await repo3.listAuthors()).some((entry) => entry.id === author.id),
    'the recorded author stays after the enabled start',
  );
  assert.deepEqual(await repo3.findSourcePageByInteraction(interaction.id), pageBefore);
  assert.deepEqual(await repo3.getAvatarJob(author.id), pendingJob);

  const enabledView = await adminJson<{ readonly items: readonly { readonly id: string }[] }>(
    third,
    'GET',
    '/api/extensions',
  );
  assert.equal(enabledView.status, 200);
  assert.deepEqual(enabledView.json.items.map((entry) => entry.id), ['telegram']);
  const enabledPage = await adminCall(third, 'GET', '/telegram/history-import');
  assert.equal(enabledPage.status, 200, 'the History import page returns while Telegram is enabled');
  const enabledImport = await adminJson<{ readonly message: string }>(
    third,
    'GET',
    '/api/telegram/imports/missing',
  );
  assert.equal(enabledImport.status, 404);
  assert.match(enabledImport.json.message, /no such telegram import/);
  const enabledHelp = await runCliResult(['--help', '--config', third.configPath], third.directory);
  assert.equal(enabledHelp.code, 0, enabledHelp.stderr);
  assert.match(enabledHelp.stdout, /^\s+telegram\s+/m);
  const servedAgain = await fetch(`${third.base}/i/${pageBefore.opaqueId}`);
  assert.equal(servedAgain.status, 200);
  assert.ok((await servedAgain.text()).includes(commentText));
  const reenabledBlocklistAdd = await adminCall(third, 'POST', '/api/blocklist-entries', {
    scope: 'telegram:*',
    authorIdentity: 'telegram:private:504',
  });
  assert.equal(reenabledBlocklistAdd.status, 201, 'the scope accepts new entries again after re-enable');
});
