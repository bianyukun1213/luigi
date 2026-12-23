import { readFile } from 'node:fs/promises';

import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { renderExtensionPageShell } from '../views/extension-page.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * Serve the registered extensions' admin pages and their declared browser
 * modules (ADR-0042). Every page has one fixed full-document address,
 * `<adminRoot>/<extensionId>/<pageId>`, and only the client entries declared by
 * registered pages get a route under `<adminRoot>/<extensionId>/client/...`.
 * The protected plugin's onRequest hook guards both with admin authentication;
 * an undeclared file, page or unregistered extension matches no route and stays
 * Fastify's native 404.
 */
export function registerExtensionPageRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;
  const navigation = admin.navigation;
  if (navigation === undefined) return;
  const registeredModules = new Set<string>();
  for (const page of navigation.pages) {
    plugin.get(`/${page.extensionId}/${page.pageId}`, async (_request, reply) =>
      reply
        .type('text/html; charset=utf-8')
        .send(renderExtensionPageShell(adminRoot, navigation.tabs, page)),
    );

    const modulePath = `/${page.extensionId}/client/${page.client}`;
    if (registeredModules.has(modulePath)) continue;
    registeredModules.add(modulePath);
    plugin.get(modulePath, async (_request, reply) => {
      let source: string;
      try {
        source = await readFile(page.clientFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          reply.callNotFound();
          return;
        }
        throw error;
      }
      reply
        .header('cache-control', 'no-cache')
        .type('text/javascript; charset=utf-8')
        .send(source);
    });
  }
}
