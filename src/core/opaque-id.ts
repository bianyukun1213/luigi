import { randomBytes } from 'node:crypto';

/**
 * The permanent URL segment of a source page.
 *
 * Minted once, stored, and never derived from anything: no silo's identifier
 * encoding reaches the source URL space, so an AT-URI or a path-bearing id
 * cannot produce a URL with a slash in the middle of it.
 */
export type OpaqueIdFactory = () => string;

/** 16 random bytes, base64url — URL-safe, 22 characters, no separators. */
export const randomOpaqueId: OpaqueIdFactory = () => randomBytes(16).toString('base64url');

/** The path a source page is served at, relative to the instance's origin. */
export function sourcePagePath(opaqueId: string): string {
  return `/i/${opaqueId}`;
}

/**
 * A public subdirectory in URL form: a leading slash, no trailing slash, and
 * the empty string for a root deployment. This is the one owner of that shape.
 */
export function normalizeBasePath(basePath: string | undefined): string {
  if (basePath === undefined) return '';
  const trimmed = basePath.trim().replace(/\/+$/, '');
  if (trimmed === '' || trimmed === '/') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/** The normalized subdirectory path of a configured public base URL. */
export function publicBasePath(baseUrl: string): string {
  return normalizeBasePath(new URL(baseUrl).pathname);
}

/**
 * The management root under a configured public base path. A root deployment
 * keeps `/admin`; a `/luigi` deployment uses `/luigi/admin`.
 */
export function adminRootPath(basePath: string | undefined): string {
  return `${normalizeBasePath(basePath)}/admin`;
}

/** The absolute URL a source page is served at. */
export function sourceUrlFor(baseUrl: string, opaqueId: string): string {
  const base = new URL(baseUrl);
  return `${base.origin}${normalizeBasePath(base.pathname)}${sourcePagePath(opaqueId)}`;
}
