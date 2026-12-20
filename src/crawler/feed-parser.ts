import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { mf2 } from 'microformats-parser';

import { parseLinkHeader } from '../delivery/endpoint-discovery.ts';

/**
 * Pure document parsing for syndication discovery.
 *
 * This module is the payload of the parser worker (ADR-0007): it has no I/O,
 * no clock, and no access to the repository. A feed document is whatever the
 * crawler fetched — an HTML identity page, an HTML h-feed, an Atom/RSS feed, or
 * an own-site post page — and the result is everything the crawler needs from
 * that one page. Entries are ordered newest first by update, then publication
 * time.
 */

export interface FeedDocumentInput {
  readonly url: string;
  readonly body: string;
  readonly contentType?: string;
  readonly linkHeader?: string;
  /**
   * Set when this is an own-site post's page. The parser then selects only that
   * entry's u-syndication (plus the page's rel=syndication) instead of
   * attributing linked entries on the same page to the requested post.
   */
  readonly ownSiteUrl?: string;
}

export interface ParsedFeedEntry {
  readonly ownSiteUrl: string;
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

/**
 * XML feed parsing options.
 *
 * `preserveOrder` keeps every element in document order, so repeated
 * `<entry>`, `<item>`, `<link>` and `<syndication>` elements never collapse
 * into a single overwritten property and a single element is still walked as
 * a one-item list. Namespace prefixes are stripped for local-name matching,
 * text and attribute values stay strings, and entities/CDATA are decoded by
 * the XML parser.
 */
const feedXmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  htmlEntities: true,
  cdataPropName: false,
  commentPropName: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

const XML_TEXT_NODE = '#text';
const XML_ATTRIBUTES_NODE = ':@';
const XML_ATTRIBUTE_PREFIX = '@_';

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

interface HtmlEntryFact {
  readonly urls: readonly string[];
  readonly syndicationUrls: readonly string[];
  readonly updatedAt?: string;
  readonly publishedAt?: string;
}

interface MutableEntry {
  readonly ownSiteUrl: string;
  readonly syndication: Set<string>;
  readonly order: number;
  updatedAt?: string;
  publishedAt?: string;
}

export function parseFeedDocument(input: FeedDocumentInput): ParsedFeedDocument {
  const body = stripBom(input.body);
  const contentType = normalizedContentType(input.contentType);
  const trimmed = stripBom(body.trimStart());

  const isHtml =
    contentType.includes('html') || /^(?:<!doctype\s+html|<html\b)/i.test(trimmed);
  if (isHtml) {
    return parseHtmlDocument(body, input.url, input.linkHeader, input.ownSiteUrl);
  }

  const isXml =
    contentType.includes('xml') ||
    contentType.includes('rss') ||
    contentType.includes('atom') ||
    /^<\?xml\b/i.test(trimmed) ||
    /^<(?:[\w.-]+:)?(?:rss|feed|rdf:RDF)\b/i.test(trimmed);
  if (isXml) {
    return parseXmlDocument(trimmed, input.url, input.linkHeader);
  }

  return parseHtmlDocument(body, input.url, input.linkHeader, input.ownSiteUrl);
}

function parseHtmlDocument(
  body: string,
  url: string,
  linkHeader: string | undefined,
  requestedOwnSiteUrl: string | undefined,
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
    const ownSiteUrl = fact.urls[0];
    if (ownSiteUrl === undefined) continue;
    rawEntries.push({
      ownSiteUrl,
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
  const chosenForOwnSiteUrl =
    requestedOwnSiteUrl === undefined
      ? entryFacts
      : matchingEntryFacts(entryFacts, requestedOwnSiteUrl);
  for (const fact of chosenForOwnSiteUrl) {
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
  requestedOwnSiteUrl: string,
): readonly HtmlEntryFact[] {
  const matching = facts.filter((fact) => fact.urls.includes(requestedOwnSiteUrl));
  if (matching.length > 0) return matching;
  return facts.length === 1 ? facts : [];
}

function parseXmlDocument(
  body: string,
  url: string,
  linkHeader: string | undefined,
): ParsedFeedDocument {
  let document: unknown;
  try {
    if (XMLValidator.validate(body) !== true) {
      return emptyXmlDocument(url, linkHeader);
    }
    document = feedXmlParser.parse(body);
  } catch {
    return emptyXmlDocument(url, linkHeader);
  }

  const rootNodes = Array.isArray(document) ? document : [];
  const rawEntries: ParsedFeedEntry[] = [];

  for (const entry of collectXmlElements(rootNodes, 'entry')) {
    rawEntries.push(parseAtomEntry(entry, url));
  }
  for (const item of collectXmlElements(rootNodes, 'item')) {
    rawEntries.push(parseRssEntry(item, url));
  }

  const documentNext = nextFromXml(rootNodes, url);
  const nextPageUrl = documentNext ?? nextFromLinkHeader(linkHeader, url);

  const merged = mergeAndOrderEntries(rawEntries);
  return {
    feedUrls: [],
    entries: merged,
    syndicationUrls: [...new Set(merged.flatMap((entry) => entry.syndicationUrls))],
    ...(nextPageUrl === undefined ? {} : { nextPageUrl }),
  };
}

function emptyXmlDocument(
  base: string,
  linkHeader: string | undefined,
): ParsedFeedDocument {
  const nextPageUrl = nextFromLinkHeader(linkHeader, base);
  return {
    feedUrls: [],
    entries: [],
    syndicationUrls: [],
    ...(nextPageUrl === undefined ? {} : { nextPageUrl }),
  };
}

function parseAtomEntry(entry: JsonRecord, base: string): ParsedFeedEntry {
  const children = xmlChildrenOf(entry);
  const { ownSiteUrl: linkedOwnSiteUrl, syndication } = scanEntryLinks(children, base, false);
  let ownSiteUrl = linkedOwnSiteUrl;

  if (ownSiteUrl === undefined) {
    ownSiteUrl = resolveHttpUrl(xmlElementText(children, 'id'), base, false);
  }

  const updatedAt = optionalText(xmlElementText(children, 'updated'));
  const publishedAt = optionalText(xmlElementText(children, 'published'));

  return {
    ownSiteUrl: ownSiteUrl ?? '',
    syndicationUrls: [...syndication],
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
  };
}

function parseRssEntry(item: JsonRecord, base: string): ParsedFeedEntry {
  const children = xmlChildrenOf(item);
  const { ownSiteUrl: linkedOwnSiteUrl, syndication } = scanEntryLinks(children, base, true);
  let ownSiteUrl = linkedOwnSiteUrl;

  if (ownSiteUrl === undefined) {
    const guid = firstXmlElement(children, 'guid');
    if (
      guid !== undefined &&
      (xmlAttributes(guid).get('ispermalink') ?? 'true').toLowerCase() !== 'false'
    ) {
      ownSiteUrl = resolveHttpUrl(xmlTextOf(xmlChildrenOf(guid)), base, false);
    }
  }

  const publishedAt =
    optionalText(xmlElementText(children, 'pubDate')) ??
    optionalText(xmlElementText(children, 'published')) ??
    optionalText(xmlElementText(children, 'date'));
  const updatedAt = optionalText(xmlElementText(children, 'updated'));

  return {
    ownSiteUrl: ownSiteUrl ?? '',
    syndicationUrls: [...syndication],
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
  };
}

function scanEntryLinks(
  entryChildren: readonly unknown[],
  base: string,
  allowLinkText: boolean,
): { readonly ownSiteUrl?: string; readonly syndication: Set<string> } {
  const syndication = new Set<string>();
  let ownSiteUrl: string | undefined;

  for (const link of collectXmlElements(entryChildren, 'link')) {
    const attributes = xmlAttributes(link);
    const relation = (attributes.get('rel') ?? '').toLowerCase();
    const href = attributes.get('href');
    if (href === undefined) {
      if (!allowLinkText || relation !== '' || ownSiteUrl !== undefined) continue;
      const resolved = resolveHttpUrl(xmlTextOf(xmlChildrenOf(link)), base, false);
      if (resolved !== undefined) ownSiteUrl = resolved;
      continue;
    }
    const resolved = resolveHttpUrl(href, base, false);
    if (resolved === undefined) continue;
    if (relation === 'syndication') {
      syndication.add(resolved);
    } else if (ownSiteUrl === undefined && (relation === '' || relation === 'alternate')) {
      ownSiteUrl = resolved;
    }
  }

  for (const value of collectXmlElements(entryChildren, 'syndication')) {
    const resolved = resolveHttpUrl(xmlTextOf(xmlChildrenOf(value)), base, false);
    if (resolved !== undefined) syndication.add(resolved);
  }

  return {
    ...(ownSiteUrl === undefined ? {} : { ownSiteUrl }),
    syndication,
  };
}

function mergeAndOrderEntries(entries: readonly ParsedFeedEntry[]): ParsedFeedEntry[] {
  const byOwnSiteUrl = new Map<string, MutableEntry>();
  let order = 0;
  for (const entry of entries) {
    if (entry.ownSiteUrl === '') continue;
    const existing = byOwnSiteUrl.get(entry.ownSiteUrl);
    if (existing !== undefined) {
      for (const syndication of entry.syndicationUrls) existing.syndication.add(syndication);
      existing.updatedAt = laterTimestamp(existing.updatedAt, entry.updatedAt);
      existing.publishedAt = laterTimestamp(existing.publishedAt, entry.publishedAt);
      continue;
    }
    byOwnSiteUrl.set(entry.ownSiteUrl, {
      ownSiteUrl: entry.ownSiteUrl,
      syndication: new Set(entry.syndicationUrls),
      ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
      ...(entry.publishedAt === undefined ? {} : { publishedAt: entry.publishedAt }),
      order: order++,
    });
  }

  return [...byOwnSiteUrl.values()]
    .sort((left, right) => {
      const byTime = entryTime(right) - entryTime(left);
      return byTime !== 0 ? byTime : left.order - right.order;
    })
    .map((entry) => ({
      ownSiteUrl: entry.ownSiteUrl,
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

function nextFromXml(nodes: readonly unknown[], base: string): string | undefined {
  const links: JsonRecord[] = [];
  walkXmlNodes(nodes, (element) => {
    const localName = element.name.toLowerCase();
    // Entry/item links describe a post. Feed pagination links live on the
    // feed or channel itself, outside any entry or item subtree.
    if (localName === 'entry' || localName === 'item') return false;
    if (localName === 'link') links.push(element.node);
  });

  for (const link of links) {
    const attributes = xmlAttributes(link);
    const relations = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/);
    if (!relations.includes('next')) continue;
    const href = attributes.get('href');
    if (href === undefined) continue;
    const resolved = fetchableUrl(href, base);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function collectXmlElements(nodes: readonly unknown[], localName: string): JsonRecord[] {
  const wanted = localName.toLowerCase();
  const found: JsonRecord[] = [];
  walkXmlNodes(nodes, (element) => {
    if (element.name.toLowerCase() === wanted) found.push(element.node);
  });
  return found;
}

function firstXmlElement(
  nodes: readonly unknown[],
  localName: string,
): JsonRecord | undefined {
  return collectXmlElements(nodes, localName)[0];
}

function xmlElementText(nodes: readonly unknown[], localName: string): string {
  const element = firstXmlElement(nodes, localName);
  return element === undefined ? '' : xmlTextOf(xmlChildrenOf(element));
}

interface XmlElement {
  readonly node: JsonRecord;
  readonly name: string;
  readonly children: readonly unknown[];
}

function xmlElementOf(node: JsonRecord): XmlElement | undefined {
  for (const key of Object.keys(node)) {
    if (key === XML_TEXT_NODE || key === XML_ATTRIBUTES_NODE) continue;
    const children = node[key];
    return { node, name: key, children: Array.isArray(children) ? children : [] };
  }
  return undefined;
}

/**
 * Walk fast-xml-parser's order-preserving node list depth-first.
 *
 * `visit` receives each element and may return `false` to skip that element's
 * subtree. Text nodes are delivered to `onText` in document order.
 */
function walkXmlNodes(
  nodes: readonly unknown[],
  visit: (element: XmlElement) => boolean | void,
  onText?: (text: string) => void,
): void {
  const pending: unknown[] = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (node !== undefined) pending.push(node);
  }
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (!isRecord(candidate)) continue;
    const text = candidate[XML_TEXT_NODE];
    if (typeof text === 'string') {
      onText?.(text);
      continue;
    }
    const element = xmlElementOf(candidate);
    if (element === undefined) continue;
    if (visit(element) === false) continue;
    for (let index = element.children.length - 1; index >= 0; index -= 1) {
      const child = element.children[index];
      if (child !== undefined) pending.push(child);
    }
  }
}

function xmlChildrenOf(node: JsonRecord): readonly unknown[] {
  return xmlElementOf(node)?.children ?? [];
}

function xmlTextOf(nodes: readonly unknown[]): string {
  const pieces: string[] = [];
  walkXmlNodes(nodes, () => {}, (text) => pieces.push(text));
  return pieces.join('').replace(/\s+/g, ' ').trim();
}

function xmlAttributes(node: JsonRecord): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  const raw = node[XML_ATTRIBUTES_NODE];
  if (!isRecord(raw)) return attributes;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    const name = key.startsWith(XML_ATTRIBUTE_PREFIX)
      ? key.slice(XML_ATTRIBUTE_PREFIX.length)
      : key;
    attributes.set(name.toLowerCase(), value);
  }
  return attributes;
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
