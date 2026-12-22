import { readFile } from 'node:fs/promises';

import { adminClientModulePath } from '../client-modules.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * Serve the native browser ES modules under `<admin root>/client/*` from the
 * client directory on disk. The protected plugin's hook guards this route with
 * the same admin cookie or bearer credential as every other admin route.
 */
export function registerClientModuleRoutes(
  plugin: LuigiFastifyInstance,
  _context: AdminRouteContext,
): void {
  plugin.get<{ Params: { '*': string } }>('/client/*', async (request, reply) => {
    const file = adminClientModulePath(request.params['*']);
    if (file === undefined) {
      reply.callNotFound();
      return;
    }
    let source: string;
    try {
      source = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reply.callNotFound();
        return;
      }
      throw error;
    }
    reply.header('cache-control', 'no-cache').type('text/javascript; charset=utf-8').send(source);
  });
}
