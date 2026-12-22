import type { FastifyInstance } from 'fastify';

import {
  AuthorizationFlowResourceSchema,
  SiloAccountResourceSchema,
} from './accounts.ts';
import { AuthorRefreshResultSchema, AuthorResourceSchema } from './authors.ts';
import { BlocklistEntryResourceSchema } from './blocklist.ts';
import { ErrorEnvelopeSchema } from './common.ts';
import { ExtensionResourceSchema } from './extensions.ts';
import {
  HistoryImportCommittedResourceSchema,
  HistoryImportCommitSummarySchema,
  HistoryImportPreviewResourceSchema,
  HistoryImportPreviewSummarySchema,
} from './history-imports.ts';
import {
  ExaminedInteractionResourceSchema,
  InteractionAccountResourceSchema,
  InteractionDetailResourceSchema,
  InteractionSummaryResourceSchema,
  SourcePageResourceSchema,
  TargetResourceSchema,
  TargetSummaryResourceSchema,
} from './interactions.ts';
import { SyndicationMappingResourceSchema } from './mappings.ts';
import { OwnSiteResourceSchema } from './own-sites.ts';
import { TaskResourceSchema } from './tasks.ts';

/**
 * Register the shared schema components that route schemas reference by
 * `$ref`: the one error envelope and every resource reused by several routes.
 * Later families add their reusable resource schemas here.
 *
 * Always reference a registered component through a `Type.Ref` reference in
 * route schemas. Putting the component's schema object directly in a response
 * map alongside `$ref` uses makes Fastify's serializer builder lose the shared
 * schema id.
 */
export function registerAdminSchemaComponents(app: FastifyInstance): void {
  app.addSchema(ErrorEnvelopeSchema);
  app.addSchema(TaskResourceSchema);
  app.addSchema(SiloAccountResourceSchema);
  app.addSchema(AuthorizationFlowResourceSchema);
  app.addSchema(ExtensionResourceSchema);
  app.addSchema(OwnSiteResourceSchema);
  app.addSchema(AuthorResourceSchema);
  app.addSchema(AuthorRefreshResultSchema);
  app.addSchema(BlocklistEntryResourceSchema);
  app.addSchema(SyndicationMappingResourceSchema);
  app.addSchema(InteractionAccountResourceSchema);
  app.addSchema(TargetSummaryResourceSchema);
  app.addSchema(SourcePageResourceSchema);
  app.addSchema(TargetResourceSchema);
  app.addSchema(InteractionSummaryResourceSchema);
  app.addSchema(InteractionDetailResourceSchema);
  app.addSchema(ExaminedInteractionResourceSchema);
  app.addSchema(HistoryImportPreviewSummarySchema);
  app.addSchema(HistoryImportCommitSummarySchema);
  app.addSchema(HistoryImportPreviewResourceSchema);
  app.addSchema(HistoryImportCommittedResourceSchema);
}
