import { BlocklistValidationError, formatChannelScope } from '../../../core/blocklist.ts';
import type { BlocklistEntry } from '../../../core/blocklist.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { AdminHttpError } from '../errors.ts';
import { ErrorEnvelopeRef, NoContentResponseSchema } from '../schemas/common.ts';
import {
  AddBlocklistEntryBodySchema,
  BlocklistEntriesQuerySchema,
  BlocklistEntryCollectionSchema,
  BlocklistEntryCreatedResponseSchema,
  BlocklistEntryParamsSchema,
  BlocklistEntryResourceRef,
  BlocklistMutationQuerySchema,
} from '../schemas/blocklist.ts';
import type {
  BlocklistEntryCollection,
  BlocklistEntryResource,
} from '../schemas/blocklist.ts';
import { renderBlocklistShell } from '../views/blocklist.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Blocklist family: the Eta shell and the RESTful blocklist-entry
 * resources.
 *
 * The route schemas (ticket 76, ADR-0041) own the request and response shapes:
 * a closed add body with non-blank strings, an optional non-blank single
 * `scope` query filter, closed query strings for the mutations, non-blank
 * separately encoded address segments, the shared entry resource, every
 * contractual error envelope and the admin-root-prefixed `Location` header on
 * a 201 creation. Scope grammar, registered-extension policy and extension-wide
 * admission stay in the blocklist service and keep their domain 400 messages
 * for well-shaped requests; trimming stays in the application.
 */
export function registerBlocklistRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/blocklist', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderBlocklistShell(adminRoot, admin.navigation?.tabs)),
  );

  plugin.get(
    '/api/blocklist-entries',
    {
      schema: {
        tags: ['Blocklist entries'],
        summary: 'List blocklist entries',
        description:
          'Returns stored blocklist entries in repository order, optionally filtered by one ' +
          'channel scope. Scope grammar and extension-wide support are validated by the blocklist service.',
        operationId: 'listBlocklistEntries',
        querystring: BlocklistEntriesQuerySchema,
        response: {
          200: BlocklistEntryCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<BlocklistEntryCollection> => {
      const entries = await mapBlocklistValidation(() =>
        admin.listBlocklistEntries(request.query.scope),
      );
      return { items: entries.map(blocklistEntryJson) };
    },
  );

  plugin.post(
    '/api/blocklist-entries',
    {
      schema: {
        tags: ['Blocklist entries'],
        summary: 'Add a blocklist entry',
        description:
          'Stores one author identity in one channel scope. A new entry answers 201 with an ' +
          'admin-root-prefixed Location header; an existing entry answers 200. Scope grammar, ' +
          'registered-extension policy and extension-wide support are validated by the blocklist service.',
        operationId: 'addBlocklistEntry',
        querystring: BlocklistMutationQuerySchema,
        body: AddBlocklistEntryBodySchema,
        response: {
          200: BlocklistEntryResourceRef,
          201: BlocklistEntryCreatedResponseSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          413: ErrorEnvelopeRef,
          415: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request, reply): Promise<BlocklistEntryResource> => {
      const { scope, authorIdentity } = request.body;
      const result = await mapBlocklistValidation(() =>
        admin.addBlocklistEntry({ scope, authorIdentity }),
      );
      if (result.created) {
        reply.code(201).header('location', blocklistEntryPath(adminRoot, result.entry));
      } else {
        reply.code(200);
      }
      return blocklistEntryJson(result.entry);
    },
  );

  plugin.delete(
    '/api/blocklist-entries/:extensionId/:channelKey/:authorIdentity',
    {
      schema: {
        tags: ['Blocklist entries'],
        summary: 'Remove a blocklist entry',
        description:
          'Removes one entry addressed by separately URL-encoded extension id, channel key and ' +
          'author identity path segments. A removed entry answers 204 with no body; an absent ' +
          'entry answers 404. Scope grammar and extension-wide support are validated by the blocklist service.',
        operationId: 'removeBlocklistEntry',
        params: BlocklistEntryParamsSchema,
        querystring: BlocklistMutationQuerySchema,
        response: {
          204: NoContentResponseSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request, reply) => {
      const { extensionId, channelKey, authorIdentity } = request.params;
      const scope = formatChannelScope({ extensionId, channelKey });
      const removed = await mapBlocklistValidation(() =>
        admin.removeBlocklistEntry({ scope, authorIdentity }),
      );
      if (!removed) {
        throw new AdminHttpError(
          404,
          `no blocklist entry for ${scope} ${authorIdentity.trim()}`,
        );
      }
      return reply.code(204).send(null);
    },
  );
}

/** Build the admin-root-prefixed item URL with each composite-key segment encoded. */
function blocklistEntryPath(adminRoot: string, entry: BlocklistEntry): string {
  const { extensionId, channelKey } = entry.scope;
  return (
    `${adminRoot}/api/blocklist-entries/` +
    `${encodeURIComponent(extensionId)}/` +
    `${encodeURIComponent(channelKey)}/` +
    `${encodeURIComponent(entry.authorIdentity)}`
  );
}

/** Map the core blocklist's invalid-input error to the admin API's 400 response. */
async function mapBlocklistValidation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BlocklistValidationError) {
      throw new AdminHttpError(400, error.message);
    }
    throw error;
  }
}

function blocklistEntryJson(entry: BlocklistEntry): BlocklistEntryResource {
  return {
    scope: formatChannelScope(entry.scope),
    extensionId: entry.scope.extensionId,
    channelKey: entry.scope.channelKey,
    authorIdentity: entry.authorIdentity,
    createdAt: entry.createdAt.toISOString(),
  };
}
