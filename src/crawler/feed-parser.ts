import { mf2 } from 'microformats-parser';

import { parseLinkHeader } from '../delivery/endpoint-discovery.ts';

/**
 * Pure document parsing for syndication discovery.
 *
 * This module is the payload of the parser worker (ADR-0007): it has no I/O,
 * no clock, and no access to the repository. A feed document is whatever the
 * crawler fetched — an HTML identity page, an HTML h-feed, an Atom/RSS feed, or
 * an entry permalink — and the result is everything the crawler needs from that
 * one page. Entries are ordered newest first by update, then publication time.
 */

export interface FeedDocumentInput {
  readonly url: string;
  readonly body: string;
  readonly contentType?: string;
  readonly linkHeader?: string;
  /**
   * Set when this is an entry's permalink page. The parser then selects only
   * that entry's u-syndication (plus the page's rel=syndication) instead of
   * attributing linked entries on the same page to the requested post.
   */
  readonly permalink?: string;
}

export interface ParsedFeedEntry {
  readonly permalink: string;
  readonly syndicationUrls: readonly string[];
  readonly updatedAt?: string;
  readonly publishedAt?: string;
}

export interface ParsedFeedDocument {
  /** Feeds advertised through rel=feed or a feed-like alternate link. */
  readonly feedUrls: readonly string[];
  /** Entries carried by an HTML h-feed, HTML entries, or an XML feed. */
  readonly entries: readonly ParsedFeedEntry[];
  /** Page-level rel=syndication plus every h-entry's u-syndication. */
  readonly syndicationUrls: readonly string[];
  /** The next page of a paginated feed or identity page. */
  readonly nextPageUrl?: string;
}

type JsonRecord = Record<string, unknown>;

interface Mf2Item {
  readonly type?: readonly string[];
  readonly properties?: Record<string, readonly unknown[]>;
  readonly children?: readonly Mf2Item[];
}

interface Mf2Document {
  readonly rels?: Readonly<Record<string, readonly string[]>>;
  readonly 'rel-urls'?: Readonly<
    Record<string, { readonly rels?: readonly string[]; readonly type?: string }>
  >;
  readonly items?: readonly Mf2Item[];
}

interface LinkElement {
  readonly attrs: ReadonlyMap<string, string>;
  readonly inner: string;
}

interface HtmlEntryFact {
  readonly urls: readonly string[];
  readonly syndicationUrls: readonly string[];
  readonly updatedAt?: string;
  readonly publishedAt?: string;
}

interface MutableEntry {
  readonly permalink: string;
  readonly syndication: Set<string>;
  readonly order: number;
  updatedAt?: string;
  publishedAt?: string;
}

export function parseFeedDocument(input: FeedDocumentInput): ParsedFeedDocument {
  const body = stripBom(input.body);
  const contentType = normalizedContentType(input.contentType);
  const trimmed = body.trimStart();

  const isHtml =
    contentType.includes('html') || /^(?:<!doctype\s+html|<html\b)/i.test(trimmed);
  if (isHtml) {
    return parseHtmlDocument(body, input.url, input.linkHeader, input.permalink);
  }

  const isXml =
    contentType.includes('xml') ||
    contentType.includes('rss') ||
    contentType.includes('atom') ||
    /^<\?xml\b/i.test(trimmed) ||
    /^<(?:rss|feed|rdf:RDF)\b/i.test(trimmed);
  if (isXml) {
    return parseXmlDocument(body, input.url, input.linkHeader);
  }

  return parseHtmlDocument(body, input.url, input.linkHeader, input.permalink);
}

function parseHtmlDocument(
  body: string,
  url: string,
  linkHeader: string | undefined,
  requestedPermalink: string | undefined,
): ParsedFeedDocument {
  let parsed: Mf2Document;
  try {
    parsed = mf2(body, { baseUrl: url }) as unknown as Mf2Document;
  } catch {
    // microformats-parser insists on at least one element inside <body>, and
    // throws for a perfectly valid head-only identity page. Add an empty
    // element in that one case and parse the document's actual relations.
    parsed = mf2(ensureBodyHasAnElement(body), { baseUrl: url }) as unknown as Mf2Document;
  }

  const feedUrls: string[] = [];
  const addFeedUrl = (value: string): void => {
    const resolved = fetchableUrl(value, url);
    if (resolved !== undefined && !feedUrls.includes(resolved)) feedUrls.push(resolved);
  };

  for (const [relation, urls] of Object.entries(parsed.rels ?? {})) {
    if (!relation.toLowerCase().split(/\s+/).includes('feed')) continue;
    for (const value of urls) addFeedUrl(value);
  }
  for (const [href, info] of Object.entries(parsed['rel-urls'] ?? {})) {
    const relations = (info.rels ?? []).map((relation) => relation.toLowerCase());
    if (!relations.includes('alternate')) continue;
    if (!isAlternateFeedType(info.type)) continue;
    addFeedUrl(href);
  }

  const entryRoots: Mf2Item[] = [];
  const visit = (items: readonly Mf2Item[] | undefined): void => {
    for (const item of items ?? []) {
      const types = (item.type ?? []).map((type) => type.toLowerCase());
      if (types.includes('h-entry')) {
        entryRoots.push(item);
      } else {
        visit(item.children);
      }
    }
  };
  visit(parsed.items);

  const entryFacts: HtmlEntryFact[] = entryRoots.map((root) => {
    const properties = root.properties ?? {};
    const urls = resolvedValues(propertyStrings(properties, 'url'), url, false);
    const syndicationUrls = resolvedValues(
      propertyStrings(properties, 'syndication'),
      url,
      false,
    );
    return {
      urls,
      syndicationUrls,
      updatedAt: firstValue(propertyStrings(properties, 'updated')),
      publishedAt: firstValue(propertyStrings(properties, 'published')),
    };
  });

  const rawEntries: ParsedFeedEntry[] = [];
  for (const fact of entryFacts) {
    const permalink = fact.urls[0];
    if (permalink === undefined) continue;
    rawEntries.push({
      permalink,
      syndicationUrls: fact.syndicationUrls,
      ...(fact.updatedAt === undefined ? {} : { updatedAt: fact.updatedAt }),
      ...(fact.publishedAt === undefined ? {} : { publishedAt: fact.publishedAt }),
    });
  }

  const pageSyndication = new Set<string>();
  for (const [relation, urls] of Object.entries(parsed.rels ?? {})) {
    if (!relation.toLowerCase().split(/\s+/).includes('syndication')) continue;
    for (const value of resolvedValues(urls, url, false)) pageSyndication.add(value);
  }
  const chosenForPermalink =
    requestedPermalink === undefined
      ? entryFacts
      : matchingEntryFacts(entryFacts, requestedPermalink);
  for (const fact of chosenForPermalink) {
    for (const syndication of fact.syndicationUrls) pageSyndication.add(syndication);
  }

  const nextFromDocument = firstResolved(nextRelationValues(parsed.rels), url, true);
  const nextPageUrl = nextFromDocument ?? nextFromLinkHeader(linkHeader, url);

  return {
    feedUrls,
    entries: mergeAndOrderEntries(rawEntries),
    syndicationUrls: [...pageSyndication],
    ...(nextPageUrl === undefined ? {} : { nextPageUrl }),
  };
}

function isAlternateFeedType(type: string | undefined): boolean {
  if (type === undefined) return true;
  const mediaType = normalizedContentType(type);
  if (mediaType === '') return true;
  return (
    mediaType === 'text/html' ||
    mediaType === 'application/xhtml+xml' ||
    mediaType === 'text/mf2+html' ||
    mediaType === 'application/feed+json' ||
    mediaType === 'application/json' ||
    mediaType.includes('rss') ||
    mediaType.includes('atom') ||
    mediaType.includes('feed') ||
    mediaType.includes('xml')
  );
}

function matchingEntryFacts(
  facts: readonly HtmlEntryFact[],
  requestedPermalink: string,
): readonly HtmlEntryFact[] {
  const matching = facts.filter((fact) => fact.urls.includes(requestedPermalink));
  if (matching.length > 0) return matching;
  return facts.length === 1 ? facts : [];
}

function parseXmlDocument(
  body: string,
  url: string,
  linkHeader: string | undefined,
): ParsedFeedDocument {
  const rawEntries: ParsedFeedEntry[] = [];

  const atomEntries = findElements(body, 'entry');
  for (const entry of atomEntries) {
    rawEntries.push(parseAtomEntry(entry.inner, url));
  }

  const rssEntries = findElements(body, 'item');
  for (const entry of rssEntries) {
    rawEntries.push(parseRssEntry(entry.inner, url));
  }

  const headerSplit = /<(?:[\w.-]+:)?(?:entry|item)\b/i.exec(body);
  const header = headerSplit === null ? body : body.slice(0, headerSplit.index);
  const documentNext = nextFromElements(findElements(header, 'link'), url);
  const nextPageUrl = documentNext ?? nextFromLinkHeader(linkHeader, url);

  const merged = mergeAndOrderEntries(rawEntries);
  return {
    feedUrls: [],
    entries: merged,
    syndicationUrls: [...new Set(merged.flatMap((entry) => entry.syndicationUrls))],
    ...(nextPageUrl === undefined ? {} : { nextPageUrl }),
  };
}

function parseAtomEntry(block: string, base: string): ParsedFeedEntry {
  const { permalink: linkedPermalink, syndication } = scanEntryLinks(block, base, false);
  let permalink = linkedPermalink;

  if (permalink === undefined) {
    const id = xmlText(findFirstElement(block, 'id')?.inner ?? '');
    permalink = resolveHttpUrl(id, base, false);
  }

  const updatedAt = optionalText(xmlText(findFirstElement(block, 'updated')?.inner ?? ''));
  const publishedAt = optionalText(xmlText(findFirstElement(block, 'published')?.inner ?? ''));

  return {
    permalink: permalink ?? '',
    syndicationUrls: [...syndication],
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
  };
}

function parseRssEntry(block: string, base: string): ParsedFeedEntry {
  const { permalink: linkedPermalink, syndication } = scanEntryLinks(block, base, true);
  let permalink = linkedPermalink;

  if (permalink === undefined) {
    const guid = findFirstElement(block, 'guid');
    if (guid !== undefined && (guid.attrs.get('ispermalink') ?? 'true').toLowerCase() !== 'false') {
      permalink = resolveHttpUrl(xmlText(guid.inner), base, false);
    }
  }

  const publishedAt =
    optionalText(xmlText(findFirstElement(block, 'pubDate')?.inner ?? '')) ??
    optionalText(xmlText(findFirstElement(block, 'published')?.inner ?? '')) ??
    optionalText(xmlText(findFirstElement(block, 'date')?.inner ?? ''));
  const updatedAt = optionalText(xmlText(findFirstElement(block, 'updated')?.inner ?? ''));

  return {
    permalink: permalink ?? '',
    syndicationUrls: [...syndication],
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
  };
}

function scanEntryLinks(
  block: string,
  base: string,
  allowLinkText: boolean,
): { readonly permalink?: string; readonly syndication: Set<string> } {
  const syndication = new Set<string>();
  let permalink: string | undefined;

  for (const link of findElements(block, 'link')) {
    const relation = (link.attrs.get('rel') ?? '').toLowerCase();
    const href = link.attrs.get('href');
    if (href === undefined) {
      if (!allowLinkText || relation !== '' || permalink !== undefined) continue;
      const resolved = resolveHttpUrl(xmlText(link.inner), base, false);
      if (resolved !== undefined) permalink = resolved;
      continue;
    }
    const resolved = resolveHttpUrl(href, base, false);
    if (resolved === undefined) continue;
    if (relation === 'syndication') {
      syndication.add(resolved);
    } else if (permalink === undefined && (relation === '' || relation === 'alternate')) {
      permalink = resolved;
    }
  }

  for (const value of findElements(block, 'syndication')) {
    const resolved = resolveHttpUrl(xmlText(value.inner), base, false);
    if (resolved !== undefined) syndication.add(resolved);
  }

  return {
    ...(permalink === undefined ? {} : { permalink }),
    syndication,
  };
}

function mergeAndOrderEntries(entries: readonly ParsedFeedEntry[]): ParsedFeedEntry[] {
  const byPermalink = new Map<string, MutableEntry>();
  let order = 0;
  for (const entry of entries) {
    if (entry.permalink === '') continue;
    const existing = byPermalink.get(entry.permalink);
    if (existing !== undefined) {
      for (const syndication of entry.syndicationUrls) existing.syndication.add(syndication);
      existing.updatedAt = laterTimestamp(existing.updatedAt, entry.updatedAt);
      existing.publishedAt = laterTimestamp(existing.publishedAt, entry.publishedAt);
      continue;
    }
    byPermalink.set(entry.permalink, {
      permalink: entry.permalink,
      syndication: new Set(entry.syndicationUrls),
      ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
      ...(entry.publishedAt === undefined ? {} : { publishedAt: entry.publishedAt }),
      order: order++,
    });
  }

  return [...byPermalink.values()]
    .sort((left, right) => {
      const byTime = entryTime(right) - entryTime(left);
      return byTime !== 0 ? byTime : left.order - right.order;
    })
    .map((entry) => ({
      permalink: entry.permalink,
      syndicationUrls: [...entry.syndication],
      ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
      ...(entry.publishedAt === undefined ? {} : { publishedAt: entry.publishedAt }),
    }));
}

function entryTime(entry: Pick<ParsedFeedEntry, 'updatedAt' | 'publishedAt'>): number {
  const candidate = entry.updatedAt ?? entry.publishedAt;
  if (candidate === undefined) return 0;
  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? parsed : 0;
}

function laterTimestamp(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  if (second === undefined) return first;
  if (first === undefined) return second;
  const firstTime = Date.parse(first);
  const secondTime = Date.parse(second);
  if (Number.isNaN(secondTime)) return first;
  if (Number.isNaN(firstTime) || secondTime >= firstTime) return second;
  return first;
}

function propertyStrings(
  properties: Readonly<Record<string, readonly unknown[]>>,
  name: string,
): string[] {
  const values = properties[name] ?? [];
  const strings: string[] = [];
  for (const value of values) {
    if (typeof value === 'string') {
      strings.push(value);
      continue;
    }
    if (isRecord(value)) {
      if (typeof value['value'] === 'string') strings.push(value['value']);
      else if (typeof value['url'] === 'string') strings.push(value['url']);
    }
  }
  return strings;
}

function resolvedValues(
  values: readonly string[],
  base: string,
  dropFragment: boolean,
): string[] {
  const resolved: string[] = [];
  for (const value of values) {
    const url = resolveHttpUrl(value, base, dropFragment);
    if (url !== undefined && !resolved.includes(url)) resolved.push(url);
  }
  return resolved;
}

function firstResolved(
  values: readonly string[],
  base: string,
  dropFragment: boolean,
): string | undefined {
  return resolvedValues(values, base, dropFragment)[0];
}

function firstValue(values: readonly string[]): string | undefined {
  const value = values[0];
  return value === undefined ? undefined : optionalText(value);
}

function resolveHttpUrl(
  value: string,
  base: string,
  dropFragment: boolean,
): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  try {
    const url = new URL(trimmed, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.hostname === '') return undefined;
    if (dropFragment) url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

function fetchableUrl(value: string, base: string): string | undefined {
  return resolveHttpUrl(value, base, true);
}

function nextFromLinkHeader(
  header: string | undefined,
  base: string,
): string | undefined {
  if (header === undefined) return undefined;
  for (const value of parseLinkHeader(header)) {
    const relations = value.params.get('rel')?.split(/\s+/).map((rel) => rel.toLowerCase());
    if (relations?.includes('next') !== true) continue;
    const resolved = fetchableUrl(value.target, base);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function nextRelationValues(
  rels: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
  const values: string[] = [];
  for (const [relation, urls] of Object.entries(rels ?? {})) {
    if (!relation.toLowerCase().split(/\s+/).includes('next')) continue;
    values.push(...urls);
  }
  return values;
}

function nextFromElements(
  links: readonly LinkElement[],
  base: string,
): string | undefined {
  for (const link of links) {
    const relations = (link.attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    if (!relations.includes('next')) continue;
    const href = link.attrs.get('href');
    if (href === undefined) continue;
    const resolved = fetchableUrl(href, base);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function findElements(xml: string, localName: string): LinkElement[] {
  const escaped = localName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tag = `(?:[\\w.-]+:)?${escaped}`;
  const pattern = new RegExp(
    `<(?:${tag})\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/(?:${tag})\\s*>)`,
    'gi',
  );
  const elements: LinkElement[] = [];
  for (const match of xml.matchAll(pattern)) {
    elements.push({
      attrs: parseTagAttributes(match[1] ?? ''),
      inner: match[2] ?? '',
    });
  }
  return elements;
}

function findFirstElement(xml: string, localName: string): LinkElement | undefined {
  return findElements(xml, localName)[0];
}

function parseTagAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const match of source.matchAll(pattern)) {
    const name = (match[1] ?? '').toLowerCase();
    if (name === '') continue;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    attributes.set(name, decodeXmlEntities(value));
  }
  return attributes;
}

function xmlText(source: string): string {
  if (source === '') return '';
  const unwrapped = source.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '');
  return decodeXmlEntities(unwrapped).replace(/\s+/g, ' ').trim();
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? safeCodePoint(code, match) : match;
    })
    .replace(/&#(\d+);/g, (match, decimal: string) => {
      const code = Number.parseInt(decimal, 10);
      return Number.isFinite(code) ? safeCodePoint(code, match) : match;
    })
    .replace(/&(amp|lt|gt|quot|apos);/g, (match, name: string) => {
      switch (name) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          return match;
      }
    });
}

function safeCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

function normalizedContentType(value: string | undefined): string {
  return (value ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function ensureBodyHasAnElement(html: string): string {
  if (/<\/body\s*>/i.test(html)) {
    return html.replace(/<\/body\s*>/i, '<div></div></body>');
  }
  return `${html}<body><div></div></body>`;
}

function optionalText(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
