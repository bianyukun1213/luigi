import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Type } from '@sinclair/typebox';

import {
  builtInExtensionAdminDeclarations,
  createExtensionRegistry,
} from '../../src/extensions/index.ts';
import type {
  ExtensionAdmin,
  ExtensionAdminRouteDeclaration,
} from '../../src/extension/interface.ts';
import {
  composeExtensionAdmin,
  extensionAdminDeclarationSources,
} from '../../src/http/admin/contributions.ts';
import { documentationAdminSurface } from '../../src/http/admin/documentation-surface.ts';
import type { OpenApiDocument } from '../../src/http/admin/openapi-types.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import type { SourcePageRenderer } from '../../src/http/app.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';

const missingPages: SourcePageRenderer = {
  async renderSourcePage() {
    return undefined;
  },
};

test('the built-in registry and static documentation compose the same declared admin contributions', () => {
  const registry = createExtensionRegistry({
    telegram: { commandMessages: REQUIRED_COMMAND_MESSAGES },
  });
  const runtimeSnapshot = composeExtensionAdmin(extensionAdminDeclarationSources(registry));
  const documentationSnapshot = composeExtensionAdmin(builtInExtensionAdminDeclarations());

  assert.deepEqual(documentationSnapshot, runtimeSnapshot);
  assert.deepEqual(
    documentationSnapshot.navigation.pages.map((page) => `${page.extensionId}/${page.pageId}`),
    ['telegram/history-import'],
  );
  assert.deepEqual(
    documentationSnapshot.routes.map((route) => `${route.method} ${route.path}`),
    [
      'POST /api/telegram/imports',
      'GET /api/telegram/imports/:importId',
      'POST /api/telegram/imports/:importId/commits',
    ],
  );
});

test('composition rejects two contributions for the same extension id', () => {
  const declaration = { directory: '/unused', pages: [], routes: [], schemas: [] };
  assert.throws(
    () =>
      composeExtensionAdmin([
        { extensionId: 'duplicate', declaration },
        { extensionId: 'duplicate', declaration },
      ]),
    /duplicate extension admin contribution: duplicate/,
  );
});

test('documentation composition never binds or caches runtime behavior but still contributes declared routes', async () => {
  const probeRoute: ExtensionAdminRouteDeclaration = {
    method: 'GET',
    path: '/probe',
    schema: {
      tags: ['Probe'],
      summary: 'Read the documentation probe',
      operationId: 'getDocumentationProbe',
      querystring: Type.Object({}, { additionalProperties: false }),
      response: {
        200: Type.Object({ ok: Type.Boolean() }, { additionalProperties: false }),
      },
    },
  };
  let bindCalls = 0;
  const fixture: ExtensionAdmin = {
    declaration: {
      directory: '/unused',
      pages: [],
      routes: [probeRoute],
      schemas: [],
    },
    bind() {
      bindCalls += 1;
      throw new Error('documentation composition must not call bind');
    },
  };
  const docs = documentationAdminSurface('/admin', [
    ...builtInExtensionAdminDeclarations(),
    { extensionId: 'probe', declaration: fixture.declaration },
  ]);

  assert.equal(bindCalls, 0);
  const probe = docs.extensionAdmin.routes.find((route) => route.extensionId === 'probe');
  assert.ok(probe !== undefined);
  assert.equal(probe.path, '/api/probe/probe');
  assert.equal('handler' in probe, false, 'static documentation has no runtime handler to invoke');

  const app = buildHttpApp({ pipeline: missingPages, admin: docs, openapi: true });
  try {
    await app.ready();
    const document = app.swagger() as unknown as OpenApiDocument;
    const operation = document.paths?.['/api/probe/probe']?.get as
      | Record<string, unknown>
      | undefined;
    assert.equal(operation?.['operationId'], 'getDocumentationProbe');
    assert.equal(bindCalls, 0);
  } finally {
    await app.close();
  }
});
