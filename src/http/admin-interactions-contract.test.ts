import { test } from 'node:test';
import assert from 'node:assert/strict';

import { stubAdminSurface } from '../fixtures/admin-surface.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';
import type {
  AdminResendOutcome,
  AdminSourcePageTombstoneOutcome,
} from './admin/surface.ts';
import type {
  AdminExaminedView,
  AdminInteractionView,
} from './admin/views/interactions.ts';
import { buildHttpApp } from './app.ts';
import type { SourcePageRenderer } from './app.ts';

/**
 * Ticket 78: the Interactions, examined-interactions, target resend and
 * source-page tombstone route schemas own request validation, response
 * serialization and the generated contract on the assembled Fastify
 * application.
 */

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

const SUMMARY_KEYS = [
  'account',
  'authorIdentity',
  'body',
  'excerpt',
  'gone',
  'goneAt',
  'id',
  'publishedAt',
  'siloItemId',
  'siloPermalink',
  'targets',
  'type',
];

const DETAIL_KEYS = [
  'account',
  'authorIdentity',
  'body',
  'createdAt',
  'excerpt',
  'gone',
  'goneAt',
  'id',
  'links',
  'publishedAt',
  'siloItemId',
  'siloPermalink',
  'sourcePage',
  'targets',
  'type',
  'updatedAt',
];

const SOURCE_PAGE_KEYS = [
  'createdAt',
  'id',
  'interactionId',
  'localPath',
  'opaqueId',
  'publicUrl',
  'state',
  'tombstoneCause',
  'updatedAt',
];

const TARGET_KEYS = [
  'attempts',
  'createdAt',
  'endpoint',
  'id',
  'lastAttemptAt',
  'lastError',
  'lastReason',
  'nextAttemptAt',
  'reasonText',
  'resendLabel',
  'resendable',
  'sourcePageId',
  'state',
  'statusCode',
  'statusUrl',
  'targetUrl',
  'updatedAt',
];

const TARGET_SUMMARY_KEYS = ['id', 'lastReason', 'state'];

const EXAMINED_KEYS = [
  'account',
  'authorIdentity',
  'body',
  'channelScope',
  'examinedAt',
  'excerpt',
  'reason',
  'siloAccountId',
  'siloItemId',
  'type',
];

const ACCOUNT_KEYS = ['accountId', 'displayName', 'extensionId', 'extensionName'];

type InteractionRecord = AdminInteractionView['interaction'];
type SourcePageRecord = NonNullable<AdminInteractionView['sourcePage']>;
type TargetRecord = AdminInteractionView['targets'][number];

const CREATED = '2026-01-01T00:00:00.000Z';

const interactionRecord: InteractionRecord = {
  id: 'interaction-1',
  siloAccountId: 'account-1',
  siloItemId: 'silo-item-1',
  type: 'like-of',
  authorIdentity: '@bob@fake.example',
  avatarVersion: 0,
  body: 'A recorded interaction.',
  siloPermalink: 'https://fake.example/@bob/1',
  publishedAt: new Date(CREATED),
  links: [{ url: 'https://own.example/post/1', role: 'in-body' }],
  contentHash: 'hash-1',
  createdAt: new Date(CREATED),
  updatedAt: new Date(CREATED),
};

const interactionPage: SourcePageRecord = {
  id: 'page-1',
  interactionId: interactionRecord.id,
  opaqueId: 'opaque-1',
  state: 'live',
  createdAt: new Date(CREATED),
  updatedAt: new Date(CREATED),
};

const failedTarget: TargetRecord = {
  id: 'target-1',
  sourcePageId: interactionPage.id,
  targetUrl: 'https://own.example/post/1',
  state: 'failed',
  attempts: 1,
  lastAttemptAt: new Date('2026-01-01T00:05:00.000Z'),
  endpoint: 'https://own.example/webmention',
  statusCode: 404,
  lastReason: 'client-error',
  lastError: 'the endpoint answered 404',
  createdAt: new Date(CREATED),
  updatedAt: new Date('2026-01-01T00:05:00.000Z'),
};

const pendingTarget: TargetRecord = {
  id: 'target-2',
  sourcePageId: interactionPage.id,
  targetUrl: 'https://own.example/post/2',
  state: 'unsent',
  attempts: 0,
  createdAt: new Date(CREATED),
  updatedAt: new Date(CREATED),
};

const fullView: AdminInteractionView = {
  interaction: interactionRecord,
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
  sourcePage: interactionPage,
  sourceUrl: 'https://public.example/i/opaque-1',
  targets: [failedTarget, pendingTarget],
};

const minimalRecord: InteractionRecord = {
  ...interactionRecord,
  id: 'interaction-minimal',
  siloItemId: 'silo-item-minimal',
  type: 'mention-of',
  authorIdentity: '@dave@fake.example',
  body: '',
  siloPermalink: undefined,
  links: [],
  publishedAt: new Date('2026-02-01T00:00:00.000Z'),
  createdAt: new Date('2026-02-01T00:00:00.000Z'),
  updatedAt: new Date('2026-02-01T00:00:00.000Z'),
};

const minimalView: AdminInteractionView = {
  interaction: minimalRecord,
  targets: [],
};

const examinedView: AdminExaminedView = {
  item: {
    siloAccountId: 'account-1',
    siloItemId: 'examined-1',
    type: 'like-of',
    authorIdentity: '@carol@fake.example',
    channelScope: 'chat:channel:1',
    body: 'A refused observation.',
    reason: 'not public on the silo',
    examinedAt: new Date(CREATED),
  },
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountIdentity: { accountId: '@alice@fake.example', displayName: 'Alice' },
};

const examinedMinimalView: AdminExaminedView = {
  item: {
    siloAccountId: 'account-2',
    siloItemId: 'examined-2',
    type: 'mention-of',
    reason: 'not public on the silo',
    examinedAt: new Date('2026-01-02T00:00:00.000Z'),
  },
};

const expectedAccount = {
  extensionId: 'fake',
  extensionName: 'Fake Application',
  accountId: '@alice@fake.example',
  displayName: 'Alice',
};

const expectedFailedTarget = {
  id: 'target-1',
  sourcePageId: 'page-1',
  targetUrl: 'https://own.example/post/1',
  state: 'failed',
  attempts: 1,
  lastAttemptAt: '2026-01-01T00:05:00.000Z',
  nextAttemptAt: null,
  endpoint: 'https://own.example/webmention',
  statusCode: 404,
  statusUrl: null,
  lastReason: 'client-error',
  lastError: 'the endpoint answered 404',
  createdAt: CREATED,
  updatedAt: '2026-01-01T00:05:00.000Z',
  reasonText: 'the destination rejected it (client error).',
  resendable: true,
  resendLabel: 'Resend',
};

const expectedPendingTarget = {
  id: 'target-2',
  sourcePageId: 'page-1',
  targetUrl: 'https://own.example/post/2',
  state: 'unsent',
  attempts: 0,
  lastAttemptAt: null,
  nextAttemptAt: null,
  endpoint: null,
  statusCode: null,
  statusUrl: null,
  lastReason: null,
  lastError: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  reasonText: 'due for delivery; no attempt has finished yet.',
  resendable: false,
  resendLabel: null,
};

const expectedSourcePage = {
  id: 'page-1',
  interactionId: 'interaction-1',
  opaqueId: 'opaque-1',
  state: 'live',
  tombstoneCause: null,
  localPath: '/i/opaque-1',
  publicUrl: 'https://public.example/i/opaque-1',
  createdAt: CREATED,
  updatedAt: CREATED,
};

const expectedFullSummary = {
  id: 'interaction-1',
  type: 'like-of',
  authorIdentity: '@bob@fake.example',
  siloItemId: 'silo-item-1',
  body: 'A recorded interaction.',
  excerpt: 'A recorded interaction.',
  siloPermalink: 'https://fake.example/@bob/1',
  publishedAt: CREATED,
  gone: false,
  goneAt: null,
  account: expectedAccount,
  targets: [
    { id: 'target-1', state: 'failed', lastReason: 'client-error' },
    { id: 'target-2', state: 'unsent', lastReason: null },
  ],
};

const expectedFullDetail = {
  id: 'interaction-1',
  type: 'like-of',
  authorIdentity: '@bob@fake.example',
  siloItemId: 'silo-item-1',
  body: 'A recorded interaction.',
  excerpt: 'A recorded interaction.',
  siloPermalink: 'https://fake.example/@bob/1',
  publishedAt: CREATED,
  gone: false,
  goneAt: null,
  account: expectedAccount,
  links: [{ url: 'https://own.example/post/1', role: 'in-body' }],
  sourcePage: expectedSourcePage,
  targets: [expectedFailedTarget, expectedPendingTarget],
  createdAt: CREATED,
  updatedAt: CREATED,
};

const expectedMinimalSummary = {
  id: 'interaction-minimal',
  type: 'mention-of',
  authorIdentity: '@dave@fake.example',
  siloItemId: 'silo-item-minimal',
  body: '',
  excerpt: '',
  siloPermalink: null,
  publishedAt: '2026-02-01T00:00:00.000Z',
  gone: false,
  goneAt: null,
  account: null,
  targets: [],
};

const expectedMinimalDetail = {
  ...expectedMinimalSummary,
  links: [],
  sourcePage: null,
  createdAt: '2026-02-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z',
};

const expectedExamined = {
  siloAccountId: 'account-1',
  siloItemId: 'examined-1',
  type: 'like-of',
  authorIdentity: '@carol@fake.example',
  channelScope: 'chat:channel:1',
  body: 'A refused observation.',
  excerpt: 'A refused observation.',
  reason: 'not public on the silo',
  examinedAt: CREATED,
  account: expectedAccount,
};

const expectedMinimalExamined = {
  siloAccountId: 'account-2',
  siloItemId: 'examined-2',
  type: 'mention-of',
  authorIdentity: null,
  channelScope: null,
  body: null,
  excerpt: null,
  reason: 'not public on the silo',
  examinedAt: '2026-01-02T00:00:00.000Z',
  account: null,
};

const resentSentTarget: TargetRecord = {
  ...failedTarget,
  state: 'sent',
  attempts: 2,
  statusCode: 200,
  lastAttemptAt: new Date('2026-01-01T00:06:00.000Z'),
  lastReason: undefined,
  lastError: undefined,
  updatedAt: new Date('2026-01-01T00:06:00.000Z'),
};

const resentNullishTarget: TargetRecord = {
  ...failedTarget,
  state: 'failed',
  attempts: 2,
  lastAttemptAt: undefined,
  endpoint: undefined,
  statusCode: undefined,
  lastReason: undefined,
  lastError: undefined,
  updatedAt: new Date('2026-01-01T00:07:00.000Z'),
};

const expectedSentTarget = {
  ...expectedFailedTarget,
  state: 'sent',
  attempts: 2,
  lastAttemptAt: '2026-01-01T00:06:00.000Z',
  statusCode: 200,
  lastReason: null,
  lastError: null,
  updatedAt: '2026-01-01T00:06:00.000Z',
  reasonText: 'the destination accepted it (2xx).',
  resendLabel: 'Re-send anyway',
};

const expectedNullishTarget = {
  id: 'target-1',
  sourcePageId: 'page-1',
  targetUrl: 'https://own.example/post/1',
  state: 'failed',
  attempts: 2,
  lastAttemptAt: null,
  nextAttemptAt: null,
  endpoint: null,
  statusCode: null,
  statusUrl: null,
  lastReason: null,
  lastError: null,
  createdAt: CREATED,
  updatedAt: '2026-01-01T00:07:00.000Z',
  reasonText: 'the destination rejected it.',
  resendable: true,
  resendLabel: 'Resend',
};

const tombstonedPage: SourcePageRecord = {
  ...interactionPage,
  state: 'tombstone',
  tombstoneCause: 'operator',
  updatedAt: new Date('2026-01-01T00:10:00.000Z'),
};

const tombstonedPageWithoutPublicUrl: SourcePageRecord = {
  id: 'page-2',
  interactionId: 'interaction-2',
  opaqueId: 'opaque/2',
  state: 'tombstone',
  tombstoneCause: 'operator',
  createdAt: new Date('2026-01-03T00:00:00.000Z'),
  updatedAt: new Date('2026-01-03T00:10:00.000Z'),
};

const expectedTombstone = {
  id: 'page-1',
  interactionId: 'interaction-1',
  opaqueId: 'opaque-1',
  state: 'tombstone',
  tombstoneCause: 'operator',
  localPath: '/i/opaque-1',
  publicUrl: 'https://public.example/i/opaque-1',
  createdAt: CREATED,
  updatedAt: '2026-01-01T00:10:00.000Z',
};

const expectedTombstoneWithoutPublicUrl = {
  id: 'page-2',
  interactionId: 'interaction-2',
  opaqueId: 'opaque/2',
  state: 'tombstone',
  tombstoneCause: 'operator',
  localPath: '/i/opaque%2F2',
  publicUrl: null,
  createdAt: '2026-01-03T00:00:00.000Z',
  updatedAt: '2026-01-03T00:10:00.000Z',
};

function isStandardValidationError(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    record['statusCode'] === 400 &&
    record['error'] === 'Bad Request' &&
    record['code'] === 'FST_ERR_VALIDATION' &&
    typeof record['message'] === 'string' &&
    Array.isArray(record['validation']) &&
    record['validation'].length > 0
  );
}

function isDomainError(
  body: unknown,
  statusCode: number,
  error: string,
  message: string,
): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    Object.keys(record).sort().join(',') === 'error,message,statusCode' &&
    record['statusCode'] === statusCode &&
    record['error'] === error &&
    record['message'] === message
  );
}

test('interaction list and detail responses serialize only declared fields with explicit optional and nullable values', async (t) => {
  const scopes: string[] = [];
  const admin = stubAdminSurface({
    async listInteractionViews(scope) {
      scopes.push(scope);
      return scope === 'all' ? [fullView, minimalView] : [fullView];
    },
    async getInteractionView(id) {
      if (id === 'interaction-1') return fullView;
      if (id === 'interaction-minimal') return minimalView;
      return undefined;
    },
    async listExaminedViews() {
      return [examinedView, examinedMinimalView];
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });

  const defaultList = await get('/admin/api/interactions');
  assert.equal(defaultList.statusCode, 200, defaultList.body);
  assert.match(defaultList.headers['content-type'] ?? '', /^application\/json/);
  const defaultBody = defaultList.json() as {
    items: Array<Record<string, unknown>>;
    scope: string;
  };
  assert.deepEqual(Object.keys(defaultBody).sort(), ['items', 'scope']);
  assert.equal(defaultBody.scope, 'default');
  assert.equal(defaultBody.items.length, 1);
  assert.deepEqual(Object.keys(defaultBody.items[0] ?? {}).sort(), SUMMARY_KEYS);
  assert.deepEqual(defaultBody.items[0], expectedFullSummary);
  const summaryAccount = defaultBody.items[0]?.['account'] as Record<string, unknown>;
  assert.deepEqual(Object.keys(summaryAccount).sort(), ACCOUNT_KEYS);
  const summaryTargets = defaultBody.items[0]?.['targets'] as Array<
    Record<string, unknown>
  >;
  for (const target of summaryTargets) {
    assert.deepEqual(Object.keys(target).sort(), TARGET_SUMMARY_KEYS);
  }

  const allList = await get('/admin/api/interactions?scope=all');
  assert.equal(allList.statusCode, 200, allList.body);
  const allBody = allList.json() as {
    items: Array<Record<string, unknown>>;
    scope: string;
  };
  assert.equal(allBody.scope, 'all');
  assert.equal(allBody.items.length, 2);
  assert.deepEqual(allBody.items[0], expectedFullSummary);
  assert.deepEqual(Object.keys(allBody.items[1] ?? {}).sort(), SUMMARY_KEYS);
  assert.deepEqual(allBody.items[1], expectedMinimalSummary);

  const explicitDefault = await get('/admin/api/interactions?scope=default');
  assert.equal(explicitDefault.statusCode, 200, explicitDefault.body);
  assert.equal((explicitDefault.json() as { scope: string }).scope, 'default');
  assert.deepEqual(scopes, ['default', 'all', 'default']);

  const detail = await get('/admin/api/interactions/interaction-1');
  assert.equal(detail.statusCode, 200, detail.body);
  assert.match(detail.headers['content-type'] ?? '', /^application\/json/);
  const detailBody = detail.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(detailBody).sort(), DETAIL_KEYS);
  assert.deepEqual(detailBody, expectedFullDetail);
  const detailSourcePage = detailBody['sourcePage'] as Record<string, unknown>;
  assert.deepEqual(Object.keys(detailSourcePage).sort(), SOURCE_PAGE_KEYS);
  const detailTargets = detailBody['targets'] as Array<Record<string, unknown>>;
  assert.equal(detailTargets.length, 2);
  for (const target of detailTargets) {
    assert.deepEqual(Object.keys(target).sort(), TARGET_KEYS);
  }
  assert.deepEqual(detailTargets[0], expectedFailedTarget);
  assert.deepEqual(detailTargets[1], expectedPendingTarget);
  const detailAccount = detailBody['account'] as Record<string, unknown>;
  assert.deepEqual(Object.keys(detailAccount).sort(), ACCOUNT_KEYS);

  const minimalDetail = await get('/admin/api/interactions/interaction-minimal');
  assert.equal(minimalDetail.statusCode, 200, minimalDetail.body);
  const minimalBody = minimalDetail.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(minimalBody).sort(), DETAIL_KEYS);
  assert.deepEqual(minimalBody, expectedMinimalDetail);

  const missingDetail = await get('/admin/api/interactions/missing-interaction');
  assert.equal(missingDetail.statusCode, 404);
  assert.ok(
    isDomainError(
      missingDetail.json(),
      404,
      'Not Found',
      'no such interaction: missing-interaction',
    ),
    missingDetail.body,
  );

  const examined = await get('/admin/api/examined-interactions');
  assert.equal(examined.statusCode, 200, examined.body);
  const examinedBody = examined.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(examinedBody), ['items']);
  assert.equal(examinedBody.items.length, 2);
  for (const item of examinedBody.items) {
    assert.deepEqual(Object.keys(item).sort(), EXAMINED_KEYS);
  }
  assert.deepEqual(examinedBody.items[0], expectedExamined);
  assert.deepEqual(examinedBody.items[1], expectedMinimalExamined);
});

test('resend answers 200 with the updated target resource and keeps its domain 404 and 409 outcomes', async (t) => {
  const resendCalls: string[] = [];
  const outcomes: Record<string, AdminResendOutcome> = {
    'target-1': { kind: 'resent', target: resentSentTarget },
    'target-nullish': { kind: 'resent', target: resentNullishTarget },
    'skipped-target': {
      kind: 'not-resendable',
      message:
        'target skipped-target is skipped; only failed, errored, or sent targets can be resent',
    },
  };
  const admin = stubAdminSurface({
    async resendTarget(id) {
      resendCalls.push(id);
      return outcomes[id] ?? { kind: 'not-found' };
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const post = (url: string, payload?: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        ...AUTHORIZATION,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { payload }),
    });

  const resent = await post('/admin/api/targets/target-1/resends');
  assert.equal(resent.statusCode, 200, resent.body);
  assert.match(resent.headers['content-type'] ?? '', /^application\/json/);
  const resentBody = resent.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(resentBody).sort(), TARGET_KEYS);
  assert.deepEqual(resentBody, expectedSentTarget);

  const explicitEmpty = await post('/admin/api/targets/target-1/resends', '{}');
  assert.equal(explicitEmpty.statusCode, 200, explicitEmpty.body);
  assert.deepEqual(explicitEmpty.json(), expectedSentTarget);

  const nullish = await post('/admin/api/targets/target-nullish/resends');
  assert.equal(nullish.statusCode, 200, nullish.body);
  const nullishBody = nullish.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(nullishBody).sort(), TARGET_KEYS);
  assert.deepEqual(nullishBody, expectedNullishTarget);

  const notResendable = await post('/admin/api/targets/skipped-target/resends');
  assert.equal(notResendable.statusCode, 409);
  assert.ok(
    isDomainError(
      notResendable.json(),
      409,
      'Conflict',
      'target skipped-target is skipped; only failed, errored, or sent targets can be resent',
    ),
    notResendable.body,
  );

  const missingTarget = await post('/admin/api/targets/missing-target/resends');
  assert.equal(missingTarget.statusCode, 404);
  assert.ok(
    isDomainError(
      missingTarget.json(),
      404,
      'Not Found',
      'no such target: missing-target',
    ),
    missingTarget.body,
  );

  assert.deepEqual(resendCalls, [
    'target-1',
    'target-1',
    'target-nullish',
    'skipped-target',
    'missing-target',
  ]);
});

test('source-page tombstone answers 200 with the operator tombstone resource, is idempotent and answers 404 when no page exists', async (t) => {
  const tombstoneCalls: string[] = [];
  const outcomes: Record<string, AdminSourcePageTombstoneOutcome> = {
    'page-1': {
      kind: 'tombstoned',
      page: tombstonedPage,
      publicUrl: 'https://public.example/i/opaque-1',
    },
    'page-2': {
      kind: 'tombstoned',
      page: tombstonedPageWithoutPublicUrl,
      // The public URL is optional; an absent one serializes as null.
      publicUrl: undefined as unknown as string,
    },
  };
  const admin = stubAdminSurface({
    async tombstoneSourcePage(id) {
      tombstoneCalls.push(id);
      return outcomes[id] ?? { kind: 'not-found' };
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin });
  t.after(() => app.close());
  const remove = (url: string) =>
    app.inject({ method: 'DELETE', url, headers: AUTHORIZATION });

  const deleted = await remove('/admin/api/source-pages/page-1');
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.match(deleted.headers['content-type'] ?? '', /^application\/json/);
  const deletedBody = deleted.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(deletedBody).sort(), SOURCE_PAGE_KEYS);
  assert.deepEqual(deletedBody, expectedTombstone);

  const repeated = await remove('/admin/api/source-pages/page-1');
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.deepEqual(repeated.json(), expectedTombstone);

  const withoutPublicUrl = await remove('/admin/api/source-pages/page-2');
  assert.equal(withoutPublicUrl.statusCode, 200, withoutPublicUrl.body);
  const withoutPublicUrlBody = withoutPublicUrl.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(withoutPublicUrlBody).sort(), SOURCE_PAGE_KEYS);
  assert.deepEqual(withoutPublicUrlBody, expectedTombstoneWithoutPublicUrl);

  const missing = await remove('/admin/api/source-pages/missing-page');
  assert.equal(missing.statusCode, 404);
  assert.ok(
    isDomainError(
      missing.json(),
      404,
      'Not Found',
      'no such source page: missing-page',
    ),
    missing.body,
  );

  assert.deepEqual(tombstoneCalls, ['page-1', 'page-1', 'page-2', 'missing-page']);
});

test('interaction request validation returns the standard 400 envelope before any handler and writes no error log', async (t) => {
  const logger = new CollectingLogger();
  const calls: string[] = [];
  const admin = stubAdminSurface({
    async listInteractionViews() {
      calls.push('listInteractionViews');
      return [];
    },
    async getInteractionView() {
      calls.push('getInteractionView');
      return undefined;
    },
    async listExaminedViews() {
      calls.push('listExaminedViews');
      return [];
    },
    async resendTarget() {
      calls.push('resendTarget');
      return { kind: 'not-found' };
    },
    async tombstoneSourcePage() {
      calls.push('tombstoneSourcePage');
      return { kind: 'not-found' };
    },
  });
  const app = buildHttpApp({ pipeline: missingPages, admin, logger });
  t.after(() => app.close());
  const get = (url: string) =>
    app.inject({ method: 'GET', url, headers: AUTHORIZATION });
  const post = (url: string, payload?: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: {
        ...AUTHORIZATION,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const remove = (url: string) =>
    app.inject({ method: 'DELETE', url, headers: AUTHORIZATION });
  const assertValidation = (
    response: Awaited<ReturnType<typeof get>>,
    label: string,
  ): void => {
    assert.equal(response.statusCode, 400, `${label}: ${response.body}`);
    assert.match(response.headers['content-type'] ?? '', /^application\/json/);
    assert.ok(
      isStandardValidationError(response.json()),
      `${label} answers the standard validation envelope: ${response.body}`,
    );
  };

  for (const query of [
    'scope=ALL',
    'scope=',
    'scope=waiting',
    'scope=all&scope=default',
    'scope=all&scope=all',
    'scope%5B%5D=all',
    'scope%5B0%5D=all',
    'unexpected=1',
    'scope=all&unexpected=1',
  ]) {
    assertValidation(
      await get(`/admin/api/interactions?${query}`),
      `GET /api/interactions?${query}`,
    );
  }

  for (const url of [
    '/admin/api/interactions/%20',
    '/admin/api/interactions/%20?scope=all',
    '/admin/api/interactions/interaction-1?unexpected=1',
    '/admin/api/interactions/interaction-1?scope=all',
    '/admin/api/examined-interactions?unexpected=1',
    '/admin/api/examined-interactions?unexpected=1&unexpected=2',
    '/admin/api/examined-interactions?items=1',
  ]) {
    assertValidation(await get(url), `GET ${url}`);
  }

  for (const url of [
    '/admin/api/targets/%20/resends',
    '/admin/api/targets/%20/resends?scope=all',
    '/admin/api/targets/target-1/resends?unexpected=1',
    '/admin/api/targets/target-1/resends?targetId=target-1',
    '/admin/api/targets/target-1/resends?targetId=target-1&targetId=target-1',
  ]) {
    assertValidation(await post(url), `POST ${url}`);
  }

  for (const payload of [
    '[]',
    'null',
    'true',
    '"resend"',
    '42',
    '{"unexpected":true}',
    '{"targetId":"target-1"}',
  ]) {
    assertValidation(
      await post('/admin/api/targets/target-1/resends', payload),
      `POST /api/targets/target-1/resends ${payload}`,
    );
  }

  for (const url of [
    '/admin/api/source-pages/%20',
    '/admin/api/source-pages/%20?scope=all',
    '/admin/api/source-pages/page-1?unexpected=1',
    '/admin/api/source-pages/page-1?unexpected=1&unexpected=2',
    '/admin/api/source-pages/page-1?pageId=page-1',
  ]) {
    assertValidation(await remove(url), `DELETE ${url}`);
  }

  assert.deepEqual(calls, [], 'no invalid request reaches an interaction handler');
  assert.deepEqual(
    logger.entries.filter((entry) => entry.level === 'error'),
    [],
    'expected validation failures are not logged as unexpected server errors',
  );
});
