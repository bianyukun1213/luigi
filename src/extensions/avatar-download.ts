import {
  AVATAR_MAX_BYTES,
  RESPONSE_TRUNCATED_HEADER,
  SiloError,
  inspectAvatarImage,
} from '../extension/interface.ts';
import type { AvatarMediaType, ExtensionContext } from '../extension/interface.ts';

/**
 * Shared avatar-download mechanics for the shipped extensions.
 *
 * It reaches the seam only through `src/extension/interface.ts`: the size
 * ceiling, truncation marker and inspection function are the same pure contract
 * the core validates with. Everything here is transport through the injected
 * `ctx.fetch`, so the core's timeouts, redirects, response ceiling and address
 * or proxy rules apply unchanged.
 */

/** The message of a thrown value, for a credential-scrubbed diagnostic. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Trimmed non-empty silo text, or undefined when it is absent or blank. */
export function trimmedText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Parse a Retry-After header given as delay-seconds or an HTTP date. */
export function retryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

/** A safe-fetch truncation marker or a declared length above the avatar ceiling. */
export function responseOversized(response: Response): boolean {
  if (response.headers.get(RESPONSE_TRUNCATED_HEADER) === '1') return true;
  const declared = response.headers.get('content-length');
  if (declared === null) return false;
  const trimmed = declared.trim();
  if (!/^\d+$/.test(trimmed)) return false;
  return Number(trimmed) > AVATAR_MAX_BYTES;
}

export type AvatarDownloadOutcome =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mediaType: AvatarMediaType }
  | { readonly kind: 'permanent' }
  | { readonly kind: 'transient'; readonly error: SiloError };

export interface AvatarDownloadOptions {
  /** The operation named in a transient error, e.g. "Mastodon avatar download". */
  readonly operation: string;
  /**
   * Whether a non-2xx status is temporary. Defaults to 408, 425, 429 and 5xx;
   * any other non-2xx answer is a permanent failure of this candidate.
   */
  readonly transientStatus?: (status: number) => boolean;
  /** Scrub credentials from transport and body-read error text. */
  readonly redact?: (text: string) => string;
}

export function defaultTransientAvatarStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Download one avatar candidate through the injected client and validate the
 * exact bytes. The one-request mechanics, the 1 MiB ceiling (declared or
 * observed), the truncation marker, magic-byte validation and the
 * transient/permanent classification live here for every shipped extension.
 */
export async function fetchAvatarBytes(
  ctx: ExtensionContext,
  url: string,
  options: AvatarDownloadOptions,
): Promise<AvatarDownloadOutcome> {
  const redact = options.redact ?? ((text: string) => text);
  const transientStatus = options.transientStatus ?? defaultTransientAvatarStatus;
  let response: Response;
  try {
    response = await ctx.fetch(url, { signal: ctx.signal });
  } catch (error) {
    return {
      kind: 'transient',
      error: new SiloError(`${options.operation} failed: ${redact(errorText(error))}`, 503),
    };
  }
  if (!response.ok) {
    if (!transientStatus(response.status)) return { kind: 'permanent' };
    return {
      kind: 'transient',
      error: new SiloError(
        `${options.operation} answered ${response.status}`,
        response.status,
        retryAfterMs(response.headers.get('retry-after')),
      ),
    };
  }
  if (responseOversized(response)) return { kind: 'permanent' };
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return {
      kind: 'transient',
      error: new SiloError(`${options.operation} failed: ${redact(errorText(error))}`, 503),
    };
  }
  if (bytes.byteLength > AVATAR_MAX_BYTES) return { kind: 'permanent' };
  const inspection = inspectAvatarImage(
    bytes,
    response.headers.get('content-type') ?? undefined,
  );
  if (!inspection.ok) return { kind: 'permanent' };
  return { kind: 'bytes', bytes, mediaType: inspection.avatar.mediaType };
}
