import { readFileSync } from 'node:fs';

/**
 * The version luigi reports for the running process. It is read once from the
 * manifest that ships beside `src/`, relative to this module so the working
 * directory never matters. A missing, unreadable or malformed manifest yields
 * null so callers can decide how to present an unknown version.
 */
export function readPackageVersion(
  packageJsonUrl: URL = new URL('../package.json', import.meta.url),
): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonUrl, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const version = (parsed as { readonly version?: unknown }).version;
    if (typeof version !== 'string' || version.trim() === '') return null;
    return version;
  } catch {
    return null;
  }
}

/** The one cached value shared by the CLI, the admin page and the health API. */
export const luigiVersion: string | null = readPackageVersion();
