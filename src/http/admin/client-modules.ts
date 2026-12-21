import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The disk directory holding the native browser ES modules served under the admin root. */
export const ADMIN_CLIENT_DIRECTORY = fileURLToPath(new URL('../client/', import.meta.url));

const CLIENT_MODULE_PATH = /^(?:[a-z0-9][a-z0-9-]*\/)*[a-z0-9][a-z0-9-]*\.js$/;

/**
 * Resolve one requested admin client module path to a `.js` file inside the
 * client directory. Any path segment that could escape the directory, a
 * non-JavaScript file and a missing path shape is rejected.
 */
export function adminClientModulePath(
  requested: string,
  clientRoot = ADMIN_CLIENT_DIRECTORY,
): string | undefined {
  if (!CLIENT_MODULE_PATH.test(requested)) return undefined;
  const root = resolve(clientRoot);
  const file = resolve(root, requested);
  if (!file.startsWith(`${root}${sep}`)) return undefined;
  return file;
}
