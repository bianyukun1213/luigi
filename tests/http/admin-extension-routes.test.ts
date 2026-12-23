import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';

import type {
  ExtensionAdmin,
  ExtensionAdminRouteDeclaration,
  SiloExtension,
} from '../../src/extension/interface.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { AdminSurface } from '../../src/http/admin.ts';
import { composeExtensionAdmin } from '../../src/http/admin/contributions.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import { ErrorEnvelopeRef } from '../../src/http/admin/schemas/common.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { walkthrough } from '../support/harness/harness.ts';
import type { Walkthrough } from '../support/harness/harness.ts';

/**
 * ADR-0042: extension admin routes own their JSON request/response schemas and
 * register under the core-fixed `/api/<extensionId>/...` namespace. Core owns
 * authentication, validation, serialization and the contract gate.
 */

const TOKEN = 'management-secret';
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

interface RouteFixture {
  readonly app: FastifyInstance;
  readonly w: Walkthrough;
  readonly admin: AdminSurface;
}

function extensionWithAdmin(id: string, admin: ExtensionAdmin): SiloExtension<never> {
  return fakeExtension({ id, displayName: id, admin }) as unknown as SiloExtension<never>;
}

async function routeFixture(
  t: { after(fn: () => void | Promise<void>): void },
  admin: ExtensionAdmin,
  id = 'demo',
): Promise<RouteFixture> {
  const w = await walkthrough({
    extension: fakeExtension({ id, displayName: id, admin }),
  });
  const surface = new AdminSurface({
    pipeline: w.pipeline,
    repository: w.repo,
    registry: w.registry,
    token: TOKEN,
    localBaseUrl: () => 'http://127.0.0.1:8731',
    ownSites: ['own.example'],
    now: () => w.clock.now(),
  });
  const app = buildHttpApp({ pipeline: w.pipeline, admin: surface });
  t.after(() => app.close());
  return { app, w, admin: surface };
}

function demoAdmin(
  observe?: (value: {
    readonly extensionId: string;
    readonly adminRoot: string;
    readonly ownSites: readonly string[];
    readonly now: Date;
    readonly hasPipeline: boolean;
    readonly hasRepository: boolean;
    readonly hasRegistry: boolean;
  }) => void,
): ExtensionAdmin {
  const widgetSchema = Type.Object(
    { id: Type.String() },
    { $id: 'DemoWidget', title: 'DemoWidget', additionalProperties: false },
  );
  const readRoute: ExtensionAdminRouteDeclaration = {
    method: 'GET',
    path: '/widgets/:widgetId',
    schema: {
      tags: ['Demo widgets'],
      summary: 'Read one demo widget',
      operationId: 'getDemoWidget',
      params: Type.Object(
        { widgetId: Type.String({ pattern: '\\S' }) },
        { additionalProperties: false },
      ),
      querystring: Type.Object(
        { verbose: Type.Optional(Type.String()) },
        { additionalProperties: false },
      ),
      response: {
        200: Type.Object(
          {
            id: Type.String(),
            verbose: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
        400: ErrorEnvelopeRef,
        401: ErrorEnvelopeRef,
        default: ErrorEnvelopeRef,
      },
    },
  };
  const createRoute: ExtensionAdminRouteDeclaration = {
    method: 'POST',
    path: '/widgets',
    schema: {
      summary: 'Create one demo widget',
      operationId: 'createDemoWidget',
      querystring: Type.Object({}, { additionalProperties: false }),
      body: Type.Object(
        { name: Type.String({ pattern: '\\S' }) },
        { additionalProperties: false },
      ),
      response: {
        201: {
          ...Type.Object(
            { id: Type.String(), name: Type.String() },
            { additionalProperties: false },
          ),
          headers: {
            location: { type: 'string', description: 'The created widget resource.' },
          },
        },
        400: ErrorEnvelopeRef,
        401: ErrorEnvelopeRef,
        413: ErrorEnvelopeRef,
        415: ErrorEnvelopeRef,
        default: ErrorEnvelopeRef,
      },
    },
  };
  return {
    declaration: {
      directory: '/unused',
      pages: [],
      routes: [readRoute, createRoute],
      schemas: [widgetSchema],
    },
    bind(host) {
      return [
        {
          route: readRoute,
          handler(request) {
            observe?.({
              extensionId: host.extensionId,
              adminRoot: host.adminRoot,
              ownSites: host.ownSites,
              now: host.now(),
              hasPipeline: typeof host.pipeline.importObservedItems === 'function',
              hasRepository: typeof host.repository.listSiloAccounts === 'function',
              hasRegistry: typeof host.registry.ids === 'function',
            });
            return {
              id: request.params.widgetId,
              verbose: request.query.verbose === 'true',
              dropped: 'must not reach the wire',
            };
          },
        },
        {
          route: createRoute,
          handler(request, reply) {
            const body = request.body as { name: string };
            reply.code(201);
            reply.header(
              'location',
              `${host.adminRoot}/api/${host.extensionId}/widgets/${body.name}`,
            );
            return { id: `created-${body.name}`, name: body.name, dropped: true };
          },
        },
      ];
    },
  };
}

test('an extension admin route registers under /api/<extensionId> with auth, validation and response serialization', async (t) => {
  let observed:
    | {
        readonly extensionId: string;
        readonly adminRoot: string;
        readonly ownSites: readonly string[];
        readonly now: Date;
        readonly hasPipeline: boolean;
        readonly hasRepository: boolean;
        readonly hasRegistry: boolean;
      }
    | undefined;
  const { app } = await routeFixture(
    t,
    demoAdmin((value) => {
      observed = value;
    }),
  );

  const read = await app.inject({
    method: 'GET',
    url: '/admin/api/demo/widgets/widget-1?verbose=true',
    headers: AUTHORIZATION,
  });
  assert.equal(read.statusCode, 200, read.body);
  assert.deepEqual(read.json(), { id: 'widget-1', verbose: true });
  assert.deepEqual(observed, {
    extensionId: 'demo',
    adminRoot: '/admin',
    ownSites: ['own.example'],
    now: new Date('2026-01-01T00:00:00.000Z'),
    hasPipeline: true,
    hasRepository: true,
    hasRegistry: true,
  });

  const unauthorized = await app.inject({
    method: 'GET',
    url: '/admin/api/demo/widgets/widget-1',
  });
  assert.equal(unauthorized.statusCode, 401);
  assert.deepEqual(unauthorized.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });

  const blank = await app.inject({
    method: 'GET',
    url: '/admin/api/demo/widgets/%20',
    headers: AUTHORIZATION,
  });
  assert.equal(blank.statusCode, 400);
  assert.equal((blank.json() as Record<string, unknown>)['error'], 'Bad Request');
  assert.match(String((blank.json() as Record<string, unknown>)['message']), /must match pattern/);

  const unknownQuery = await app.inject({
    method: 'GET',
    url: '/admin/api/demo/widgets/widget-1?unexpected=1',
    headers: AUTHORIZATION,
  });
  assert.equal(unknownQuery.statusCode, 400);

  const created = await app.inject({
    method: 'POST',
    url: '/admin/api/demo/widgets',
    headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
    payload: JSON.stringify({ name: 'first' }),
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.headers.location, '/admin/api/demo/widgets/first');
  assert.deepEqual(created.json(), { id: 'created-first', name: 'first' });

  const wrongBody = await app.inject({
    method: 'POST',
    url: '/admin/api/demo/widgets',
    headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
    payload: JSON.stringify({ name: 'first', unexpected: true }),
  });
  assert.equal(wrongBody.statusCode, 400);

  const unauthorizedInvalidBody = await app.inject({
    method: 'POST',
    url: '/admin/api/demo/widgets',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ unexpected: true }),
  });
  assert.equal(
    unauthorizedInvalidBody.statusCode,
    401,
    'authentication runs before body validation on extension routes',
  );

  const topLevel = await app.inject({
    method: 'GET',
    url: '/admin/api/widgets/widget-1',
    headers: AUTHORIZATION,
  });
  assert.equal(topLevel.statusCode, 404, 'the top-level /api namespace stays core-owned');
  const wrongExtension = await app.inject({
    method: 'GET',
    url: '/admin/api/other/widgets/widget-1',
    headers: AUTHORIZATION,
  });
  assert.equal(wrongExtension.statusCode, 404, 'another extension namespace is not claimed');
});

test('extension admin routes reject out-of-namespace paths and duplicate routes at startup', async () => {
  const w = await walkthrough();
  const adminFor = (routes: readonly ExtensionAdminRouteDeclaration[]): ExtensionAdmin => ({
    declaration: { directory: '/unused', pages: [], routes, schemas: [] },
    bind() {
      return routes.map((route) => ({ route, handler: () => ({ ok: true }) }));
    },
  });

  const trySurface = (routes: readonly ExtensionAdminRouteDeclaration[]): AdminSurface => {
    const registry = new ExtensionRegistry();
    registry.register(extensionWithAdmin('demo', adminFor(routes)));
    return new AdminSurface({
      pipeline: w.pipeline,
      repository: w.repo,
      registry,
      token: TOKEN,
      localBaseUrl: () => 'http://127.0.0.1:8731',
      ownSites: [],
    });
  };

  const readRoute = (path: string): ExtensionAdminRouteDeclaration => ({
    method: 'GET',
    path,
    schema: {
      querystring: Type.Object({}, { additionalProperties: false }),
      response: { 200: Type.Object({ ok: Type.Boolean() }), 400: ErrorEnvelopeRef, 401: ErrorEnvelopeRef, default: ErrorEnvelopeRef },
    },
  });

  for (const path of ['/api/other/widgets', '/api', 'widgets', '/../escape', '/widgets?x=1']) {
    assert.throws(
      () => trySurface([readRoute(path)]),
      /extension admin route demo/,
      `path ${JSON.stringify(path)} is refused at startup`,
    );
  }

  assert.throws(
    () => trySurface([readRoute('/widgets'), readRoute('/widgets')]),
    /duplicate extension admin route: GET \/api\/demo\/widgets/,
  );

  assert.doesNotThrow(() =>
    trySurface([
      readRoute('/widgets'),
      {
        ...readRoute('/widgets'),
        method: 'POST',
        schema: {
          ...readRoute('/widgets').schema,
          body: Type.Object({}, { additionalProperties: false }),
          response: {
            200: Type.Object({ ok: Type.Boolean() }),
            400: ErrorEnvelopeRef,
            401: ErrorEnvelopeRef,
            413: ErrorEnvelopeRef,
            415: ErrorEnvelopeRef,
            default: ErrorEnvelopeRef,
          },
        },
      },
    ]),
  );

  assert.throws(
    () => trySurface([{ ...readRoute('/widgets'), schema: undefined as never }]),
    /declares a route schema/,
  );
  assert.throws(
    () =>
      trySurface([
        {
          ...readRoute('/widgets'),
          schema: {
            querystring: Type.Object({}, { additionalProperties: false }),
          } as never,
        },
      ]),
    /declares response schemas/,
  );
});

test('runtime binding runs once and must cover every declared route exactly once', async () => {
  const w = await walkthrough();
  const firstRoute: ExtensionAdminRouteDeclaration = {
    method: 'GET',
    path: '/first',
    schema: { response: { 200: Type.Object({ ok: Type.Boolean() }) } },
  };
  const secondRoute: ExtensionAdminRouteDeclaration = {
    method: 'GET',
    path: '/second',
    schema: { response: { 200: Type.Object({ ok: Type.Boolean() }) } },
  };
  const adminWith = (bind?: ExtensionAdmin['bind']): ExtensionAdmin => ({
    declaration: {
      directory: '/unused',
      pages: [],
      routes: [firstRoute, secondRoute],
      schemas: [],
    },
    ...(bind === undefined ? {} : { bind }),
  });
  const trySurface = (admin: ExtensionAdmin): AdminSurface => {
    const registry = new ExtensionRegistry();
    registry.register(extensionWithAdmin('demo', admin));
    return new AdminSurface({
      pipeline: w.pipeline,
      repository: w.repo,
      registry,
      token: TOKEN,
      localBaseUrl: () => 'http://127.0.0.1:8731',
      ownSites: [],
    });
  };
  const ok = () => ({ handler: () => ({ ok: true }) });

  let bindCalls = 0;
  const surface = trySurface(
    adminWith(() => {
      bindCalls += 1;
      return [
        { route: firstRoute, ...ok() },
        { route: secondRoute, ...ok() },
      ];
    }),
  );
  assert.equal(bindCalls, 1);
  assert.deepEqual(
    surface.extensionAdmin.routes.map((route) => `${route.method} ${route.path}`),
    ['GET /api/demo/first', 'GET /api/demo/second'],
  );

  assert.throws(
    () => trySurface(adminWith()),
    /extension admin demo: declares routes without a bind contribution/,
  );
  assert.throws(
    () => trySurface(adminWith(() => [{ route: firstRoute, ...ok() }])),
    /extension admin demo: missing bound route behavior for GET \/second/,
  );
  assert.throws(
    () =>
      trySurface(
        adminWith(() => [
          { route: firstRoute, ...ok() },
          { route: firstRoute, ...ok() },
          { route: secondRoute, ...ok() },
        ]),
      ),
    /extension admin demo: duplicate bound route GET \/first/,
  );
  assert.throws(
    () =>
      trySurface(
        adminWith(() => [
          { route: firstRoute, ...ok() },
          { route: secondRoute, ...ok() },
          { route: { ...firstRoute }, ...ok() },
        ]),
      ),
    /extension admin demo: bind returned an unknown route/,
  );
  assert.throws(
    () =>
      trySurface(
        adminWith(() => [
          { route: firstRoute, handler: undefined as never },
          { route: secondRoute, ...ok() },
        ]),
      ),
    /bound route GET \/first must have a handler/,
  );
});

test('the owning extension tag replaces every declared extension ownership tag', () => {
  const route: ExtensionAdminRouteDeclaration = {
    method: 'GET',
    path: '/widgets',
    schema: {
      tags: ['extension:other', 'extension:demo', 'Demo widgets'],
      querystring: Type.Object({}, { additionalProperties: false }),
      response: { 200: Type.Object({ ok: Type.Boolean() }) },
    },
  };
  const { routes } = composeExtensionAdmin([
    {
      extensionId: 'demo',
      declaration: {
        directory: '/unused',
        pages: [],
        routes: [route],
        schemas: [],
      },
    },
  ]);
  assert.equal(routes.length, 1);
  assert.deepEqual(
    routes[0]?.schema.tags,
    ['Demo widgets', 'extension:demo'],
    'only the core-injected ownership tag survives, so docs cannot attribute the route to another extension',
  );
});

test('extension admin routes exist only while their extension is registered', async (t) => {
  const w = await walkthrough({
    extension: fakeExtension({ id: 'other', displayName: 'Other' }),
  });
  const surface = new AdminSurface({
    pipeline: w.pipeline,
    repository: w.repo,
    registry: w.registry,
    token: TOKEN,
    localBaseUrl: () => 'http://127.0.0.1:8731',
    ownSites: [],
  });
  const app = buildHttpApp({ pipeline: w.pipeline, admin: surface });
  t.after(() => app.close());
  for (const request of [
    { method: 'GET' as const, url: '/admin/api/demo/widgets/widget-1' },
    { method: 'POST' as const, url: '/admin/api/demo/widgets' },
  ]) {
    const response = await app.inject({
      ...request,
      headers: { ...AUTHORIZATION, 'content-type': 'application/json' },
      ...(request.method === 'POST' ? { payload: '{}' } : {}),
    });
    assert.equal(
      response.statusCode,
      404,
      `${request.method} ${request.url} is not registered by an absent extension`,
    );
    assert.deepEqual(response.json(), {
      statusCode: 404,
      error: 'Not Found',
      message: `Route ${request.method}:${request.url} not found`,
    });
  }
});
