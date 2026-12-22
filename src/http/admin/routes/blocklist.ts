import type { FastifyReply } from 'fastify';

import { BlocklistValidationError, formatChannelScope } from '../../../core/blocklist.ts';
import type { BlocklistEntry } from '../../../core/blocklist.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { AdminHttpError } from '../errors.ts';
import { renderBlocklistShell } from '../views/blocklist.ts';
import type { AdminRouteContext } from './context.ts';
import { firstRequestValue } from './request-values.ts';

/**
 * The Blocklist family: the Eta shell and the RESTful blocklist-entry
 * resources. Luigi's blocklist service and registered-extension policy stay
 * the source of truth; this module maps their outcomes to HTTP.
 */

interface BlocklistAddBody {
  scope: string;
  authorIdentity: string;
}

/** The JSON add body is an object with two strict strings; extra fields are ignored. */
const addBlocklistBodySchema = {
  body: {
    type: 'object',
    required: ['scope', 'authorIdentity'],
    properties: {
      scope: { type: 'string' },
      authorIdentity: { type: 'string' },
    },
    additionalProperties: true,
  },
};

export function registerBlocklistRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/blocklist', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(renderBlocklistShell(adminRoot)),
  );

  plugin.get('/api/blocklist-entries', async (request) => {
    const scope = firstRequestValue(request.query, 'scope');
    const entries = await mapBlocklistValidation(() => admin.listBlocklistEntries(scope));
    return { items: entries.map(blocklistEntryJson) };
  });

  plugin.post<{ Body: BlocklistAddBody }>(
    '/api/blocklist-entries',
    { schema: addBlocklistBodySchema },
    async (request, reply) => {
      const { scope, authorIdentity } = request.body;
      const result = await mapBlocklistValidation(() =>
        admin.addBlocklistEntry({ scope, authorIdentity }),
      );
      if (result.created) {
        reply.code(201).header('location', blocklistEntryPath(adminRoot, result.entry));
      } else {
        reply.code(200);
      }
      return reply.send(blocklistEntryJson(result.entry));
    },
  );

  plugin.delete<{
    Params: { extensionId: string; channelKey: string; authorIdentity: string };
  }>(
    '/api/blocklist-entries/:extensionId/:channelKey/:authorIdentity',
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
      return emptyNoContent(reply);
    },
  );
}

function emptyNoContent(reply: FastifyReply): FastifyReply {
  return reply.code(204).send();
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

function blocklistEntryJson(entry: BlocklistEntry): {
  scope: string;
  extensionId: string;
  channelKey: string;
  authorIdentity: string;
  createdAt: string;
} {
  return {
    scope: formatChannelScope(entry.scope),
    extensionId: entry.scope.extensionId,
    channelKey: entry.scope.channelKey,
    authorIdentity: entry.authorIdentity,
    createdAt: entry.createdAt.toISOString(),
  };
}
