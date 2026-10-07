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

/** The absolute URL a source page is served at. */
export function sourceUrlFor(baseUrl: string, opaqueId: string): string {
  return new URL(sourcePagePath(opaqueId), baseUrl).href;
}
