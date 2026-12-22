import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildHttpApp } from '../app.ts';
import { AdminAuthenticator } from './auth.ts';
import { adminOpenApiSwaggerOptions } from './openapi-config.ts';
import { renderAdminApiReference } from './openapi-markdown.ts';
import type { OpenApiDocument } from './openapi-types.ts';
import type { AdminRouteSurface } from './surface.ts';

/**
 * Static Admin JSON API documentation generation (ADR-0041).
 *
 * The generator builds the application through the shared `buildHttpApp`
 * builder with `@fastify/swagger` registered for that process only, asks the
 * assembled app for its OpenAPI document and renders the committed Markdown
 * reference from the same document. The running service never registers this
 * plugin, a documentation JSON route or a Swagger UI route.
 */

export const OPENAPI_ARTIFACT_PATH = 'openapi.json';
export const REFERENCE_ARTIFACT_PATH = 'docs/reference/admin-json-api.md';

const repositoryRoot = new URL('../../../', import.meta.url);

/** A route-surface stub used only to register every admin route for generation. */
export function documentationAdminSurface(adminRoot = '/admin'): AdminRouteSurface {
  const unavailable = (operation: string): never => {
    throw new Error(`openapi generation must not call AdminRouteSurface.${operation}`);
  };
  return {
    adminRoot,
    ownSites: [],
    auth: new AdminAuthenticator('openapi-generation', adminRoot),
    async listAccountViews() {
      return unavailable('listAccountViews');
    },
    async getAccountView() {
      return unavailable('getAccountView');
    },
    listExtensionViews() {
      return unavailable('listExtensionViews');
    },
    async listAuthorViews() {
      return unavailable('listAuthorViews');
    },
    async getAuthorView() {
      return unavailable('getAuthorView');
    },
    async refreshAuthor() {
      return unavailable('refreshAuthor');
    },
    async connectAccount() {
      return unavailable('connectAccount');
    },
    async disconnectAccount() {
      return unavailable('disconnectAccount');
    },
    startRedirectFlow() {
      return unavailable('startRedirectFlow');
    },
    getRedirectFlow() {
      return unavailable('getRedirectFlow');
    },
    async completeOAuthCallback() {
      return unavailable('completeOAuthCallback');
    },
    async listBlocklistEntries() {
      return unavailable('listBlocklistEntries');
    },
    async addBlocklistEntry() {
      return unavailable('addBlocklistEntry');
    },
    async removeBlocklistEntry() {
      return unavailable('removeBlocklistEntry');
    },
    async listInteractionViews() {
      return unavailable('listInteractionViews');
    },
    async getInteractionView() {
      return unavailable('getInteractionView');
    },
    async listExaminedViews() {
      return unavailable('listExaminedViews');
    },
    async resendTarget() {
      return unavailable('resendTarget');
    },
    async tombstoneSourcePage() {
      return unavailable('tombstoneSourcePage');
    },
    async listSyndicationMappings() {
      return unavailable('listSyndicationMappings');
    },
    async getDiscoveryState() {
      return unavailable('getDiscoveryState');
    },
    async importSyndicationMappings() {
      return unavailable('importSyndicationMappings');
    },
    async listTaskViews() {
      return unavailable('listTaskViews');
    },
    triggerTask() {
      return unavailable('triggerTask');
    },
    async createHistoryImport() {
      return unavailable('createHistoryImport');
    },
    getHistoryImport() {
      return unavailable('getHistoryImport');
    },
    async commitHistoryImport() {
      return unavailable('commitHistoryImport');
    },
  };
}

/** Build the app through the shared builder and read its OpenAPI document. */
export async function buildOpenApiDocument(): Promise<OpenApiDocument> {
  const app = buildHttpApp({
    pipeline: {
      async renderSourcePage() {
        return undefined;
      },
    },
    admin: documentationAdminSurface('/admin'),
    openapi: true,
  });
  try {
    await app.ready();
    return app.swagger() as unknown as OpenApiDocument;
  } finally {
    await app.close();
  }
}

/** The exact bytes written to the committed OpenAPI document. */
export function serializeOpenApiDocument(document: OpenApiDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export interface GeneratedAdminOpenApiArtifacts {
  readonly document: OpenApiDocument;
  readonly openapiJson: string;
  readonly referenceMarkdown: string;
}

/** Regenerate both committed artifacts in memory. */
export async function generateAdminOpenApiArtifacts(): Promise<GeneratedAdminOpenApiArtifacts> {
  const document = await buildOpenApiDocument();
  return {
    document,
    openapiJson: serializeOpenApiDocument(document),
    referenceMarkdown: renderAdminApiReference(document),
  };
}

export interface WrittenAdminOpenApiArtifacts extends GeneratedAdminOpenApiArtifacts {
  readonly openapiPath: string;
  readonly referencePath: string;
}

/** Write the committed OpenAPI document and generated Markdown reference. */
export async function writeAdminOpenApiArtifacts(
  targetRoot: URL | string = repositoryRoot,
): Promise<WrittenAdminOpenApiArtifacts> {
  const artifacts = await generateAdminOpenApiArtifacts();
  const root = typeof targetRoot === 'string' ? targetRoot : fileURLToPath(targetRoot);
  const openapiPath = join(root, OPENAPI_ARTIFACT_PATH);
  const referencePath = join(root, REFERENCE_ARTIFACT_PATH);
  await mkdir(dirname(referencePath), { recursive: true });
  await writeFile(openapiPath, artifacts.openapiJson, 'utf8');
  await writeFile(referencePath, artifacts.referenceMarkdown, 'utf8');
  return { ...artifacts, openapiPath, referencePath };
}

/** Exported for tests that need to construct an app with the generation plugin. */
export { adminOpenApiSwaggerOptions };
