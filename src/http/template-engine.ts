import { fileURLToPath } from 'node:url';

import { Eta } from 'eta';

/**
 * The one Eta engine shared by every server-rendered page.
 *
 * Templates live beside this module under `templates/`, so resolution follows
 * the installed module and never the process working directory. Automatic
 * escaping is the template default; raw output is reserved for trusted layout
 * bodies, includes and Luigi-owned presentation fragments. Compiled templates
 * are cached only when the deployment identifies itself as production, while
 * every render still receives the current view data.
 */
const eta = new Eta({
  views: fileURLToPath(new URL('./templates', import.meta.url)),
  autoEscape: true,
  cache: process.env.NODE_ENV === 'production',
});

/** Render one named template from the shared web-layer template directory. */
export function renderTemplate<T extends object>(name: string, data: T): string {
  return eta.render(name, data);
}
