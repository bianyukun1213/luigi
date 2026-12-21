import type { FastifyInstance, FastifyReply } from 'fastify';

import { BlocklistValidationError, formatChannelScope } from '../../../core/blocklist.ts';
import type { BlocklistEntry } from '../../../core/blocklist.ts';
import type { AdminBlocklistPageView } from '../surface.ts';
import { renderBlocklistPage } from '../views/blocklist.ts';
import type { BlocklistNotice } from '../views/blocklist.ts';
import type { AdminRouteContext } from './context.ts';
import { AdminRouteError } from './errors.ts';
import { firstRequestValue } from './request-values.ts';

/**
 * The Blocklist family on Fastify (ticket 40): the page with its filter and
 * notices, the add and remove HTML forms, and the JSON list, add and delete
 * routes. Luigi's blocklist service and registered-extension policy stay the
 * source of truth; this module maps their outcomes to HTTP.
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
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/blocklist', async (request, reply) => {
    const rawScope = firstRequestValue(request.query, 'scope');
    const notice = blocklistNotice(firstRequestValue(request.query, 'notice'));
    const page = await admin.blocklistPage({
      ...(rawScope === undefined ? {} : { filter: rawScope }),
      ...(notice === undefined ? {} : { notice }),
    });
    return sendBlocklistPage(reply, page, adminRoot);
  });

  plugin.post('/blocklist', async (request, reply) => {
    const scope = firstRequestValue(request.body, 'scope') ?? '';
    const authorIdentity = firstRequestValue(request.body, 'authorIdentity') ?? '';
    const filter = firstRequestValue(request.body, 'filter');
    try {
      const result = await admin.addBlocklistEntry({ scope, authorIdentity });
      return redirectSeeOther(
        reply,
        `${adminRoot}/blocklist?notice=${result.created ? 'added' : 'exists'}`,
      );
    } catch (error) {
      if (!(error instanceof BlocklistValidationError)) throw error;
      const page = await admin.blocklistPage(
        {
          error: error.message,
          submittedScope: scope,
          submittedAuthorIdentity: authorIdentity,
          ...(filter === undefined ? {} : { filter }),
        },
        400,
      );
      return sendBlocklistPage(reply, page, adminRoot);
    }
  });

  plugin.post('/blocklist/remove', async (request, reply) => {
    const scope = firstRequestValue(request.body, 'scope') ?? '';
    const authorIdentity = firstRequestValue(request.body, 'authorIdentity') ?? '';
    try {
      const removed = await admin.removeBlocklistEntry({ scope, authorIdentity });
      return redirectSeeOther(
        reply,
        `${adminRoot}/blocklist?notice=${removed ? 'removed' : 'absent'}`,
      );
    } catch (error) {
      if (!(error instanceof BlocklistValidationError)) throw error;
      const page = await admin.blocklistPage({ error: error.message }, 400);
      return sendBlocklistPage(reply, page, adminRoot);
    }
  });

  plugin.get('/api/blocklist', async (request) => {
    const scope = firstRequestValue(request.query, 'scope');
    const entries = await mapBlocklistValidation(() => admin.listBlocklistEntries(scope));
    return { count: entries.length, entries: entries.map(blocklistEntryJson) };
  });

  plugin.post<{ Body: BlocklistAddBody }>(
    '/api/blocklist',
    { schema: addBlocklistBodySchema },
    async (request) => {
      const { scope, authorIdentity } = request.body;
      const result = await mapBlocklistValidation(() =>
        admin.addBlocklistEntry({ scope, authorIdentity }),
      );
      return { entry: blocklistEntryJson(result.entry) };
    },
  );

  plugin.delete('/api/blocklist', async (request) => {
    const scope = requireQueryString(request.query, 'scope');
    const authorIdentity = requireQueryString(request.query, 'authorIdentity');
    const removed = await mapBlocklistValidation(() =>
      admin.removeBlocklistEntry({ scope, authorIdentity }),
    );
    return { removed };
  });
}

function sendBlocklistPage(
  reply: FastifyReply,
  page: AdminBlocklistPageView,
  adminRoot: string,
): FastifyReply {
  return reply
    .code(page.status)
    .type('text/html; charset=utf-8')
    .send(renderBlocklistPage(page.entries, page.scopes, page.state, adminRoot));
}

function redirectSeeOther(reply: FastifyReply, location: string): FastifyReply {
  return reply.code(303).header('location', location).send();
}

/** Map a redirect's notice query value to one of the fixed confirmation codes. */
function blocklistNotice(value: string | undefined): BlocklistNotice | undefined {
  switch (value) {
    case 'added':
    case 'exists':
    case 'removed':
    case 'absent':
      return value;
    default:
      return undefined;
  }
}

function requireQueryString(query: unknown, name: string): string {
  const value = firstRequestValue(query, name);
  if (value === undefined || value.trim() === '') {
    throw new AdminRouteError(400, `${name} is required and must be a non-empty string`);
  }
  return value;
}

/** Map the core blocklist's invalid-input error to the admin API's 400 response. */
async function mapBlocklistValidation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BlocklistValidationError) {
      throw new AdminRouteError(400, error.message);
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
