import { errorMessage } from './errors.ts';

/**
 * The hand-import grammar for syndication mappings.
 *
 * A mapping file is JSON: either `{ "mappings": [ ... ] }` or a bare array of
 * `{ "siloCopyUrl": "...", "ownSiteUrl": "..." }` objects. Both URLs must be
 * absolute http(s) URLs; whether the own-site URL is actually one of the
 * configured own sites is decided by target computation, where configuration
 * is available and where a mapping to anywhere else is dropped.
 * The top-level object accepts only `mappings` and each entry accepts only
 * `siloCopyUrl` and `ownSiteUrl`; any other field throws a MappingImportError.
 *
 * Validation is total before anything is written: the first bad entry throws,
 * so a malformed import cannot land half a batch.
 */

export interface MappingPair {
  /** URL of the user's silo copy. */
  readonly siloCopyUrl: string;
  /** URL of the user's own-site post it syndicates. */
  readonly ownSiteUrl: string;
}

export class MappingImportError extends Error {
  /** 1-based entry position when a particular entry is at fault. */
  readonly index?: number;
  readonly field?: string;

  constructor(message: string, details: { index?: number; field?: string } = {}) {
    super(message);
    this.name = 'MappingImportError';
    this.index = details.index;
    this.field = details.field;
  }
}

/**
 * Validate one parsed JSON import document. Returns its entries in file order;
 * duplicate pairs are left for the repository's idempotent upsert to collapse.
 */
export function parseMappingImportDocument(value: unknown): MappingPair[] {
  let entries: unknown;
  if (Array.isArray(value)) {
    entries = value;
  } else if (isRecord(value)) {
    rejectUnknownFields(value, ['mappings'], undefined);
    entries = value['mappings'];
  } else {
    entries = undefined;
  }
  if (!Array.isArray(entries)) {
    throw new MappingImportError(
      'the mapping import must be an array of {siloCopyUrl, ownSiteUrl} objects or ' +
        'an object with a mappings array',
      { field: 'mappings' },
    );
  }

  return entries.map((entry, position) => {
    const index = position + 1;
    if (!isRecord(entry)) {
      throw new MappingImportError(
        `mapping ${index} must be an object with siloCopyUrl and ownSiteUrl`,
        { index },
      );
    }
    rejectUnknownFields(entry, ['siloCopyUrl', 'ownSiteUrl'], index);
    return {
      siloCopyUrl: mappingUrl(entry['siloCopyUrl'], 'siloCopyUrl', index),
      ownSiteUrl: mappingUrl(entry['ownSiteUrl'], 'ownSiteUrl', index),
    };
  });
}

/** Parse and validate the text of a mapping import file. */
export function parseMappingImportText(text: string): MappingPair[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    throw new MappingImportError(
      `the mapping import is not valid JSON: ${errorMessage(error)}`,
      { field: 'config' },
    );
  }
  return parseMappingImportDocument(parsed);
}

function mappingUrl(value: unknown, field: string, index: number): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new MappingImportError(
      `mapping ${index}: ${field} is required and must be an absolute http(s) URL string`,
      { index, field },
    );
  }
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MappingImportError(
      `mapping ${index}: ${field} must be an absolute http(s) URL: ${JSON.stringify(value)}`,
      { index, field },
    );
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname === ''
  ) {
    throw new MappingImportError(
      `mapping ${index}: ${field} must be an absolute http(s) URL: ${JSON.stringify(value)}`,
      { index, field },
    );
  }
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  accepted: readonly string[],
  index: number | undefined,
): void {
  for (const key of Object.keys(record)) {
    if (accepted.includes(key)) continue;
    const prefix = index === undefined ? 'the mapping import' : `mapping ${index}`;
    const acceptedText =
      accepted.length === 1 ? `only ${accepted[0]}` : accepted.join(' and ');
    throw new MappingImportError(
      `${prefix}: unknown field ${JSON.stringify(key)} is not accepted; expected ${acceptedText}`,
      index === undefined ? { field: key } : { index, field: key },
    );
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
