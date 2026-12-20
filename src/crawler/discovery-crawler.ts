import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { OwnSiteDomains } from '../core/own-sites.ts';
import { domainOf, isOwnSiteUrl, ownSiteDomainsFrom } from '../core/own-sites.ts';
import type { Pipeline } from '../core/pipeline.ts';
import type {
  CrawledPageRecord,
  DiscoveredSyndicationUpdate,
  Repository,
} from '../repository/interface.ts';
import type { ParsedFeedDocument } from './feed-parser.ts';
import type { FeedDocumentParser } from './worker-feed-parser.ts';
import { WorkerFeedParser } from './worker-feed-parser.ts';

/**
 * The h-feed crawler: the mapping store fills itself from the user's own site.
 *
 * A run fetches each configured own site's identity page, follows rel=feed and
 * feed-like alternate links, and processes paginated feeds one page at a time.
 * A feed entry's own syndication links are read without fetching its own-site
 * page; when the feed copy carries none, the own-site page is examined instead.
 * An own-site page that was examined and carried no syndication link is
 * remembered as a negative result, so an unchanged feed does not cause it to
 * be fetched again. A page that previously carried links stays eligible for
 * re-checking, and an active discovered mapping whose entry disappeared from
 * the feed is re-checked so a removed link stops being used.
 *
 * Parsing happens in a worker thread. This class only performs network and
 * repository I/O, and releases each parsed page before fetching the next.
 */

export interface DiscoveryCrawlerOptions {
  readonly pipeline: Pipeline;
  readonly repository: Repository;
  readonly ownSites: Iterable<string>;
  /**
   * The identity pages to start from. Defaults to the root of each configured
   * own-site domain over HTTPS, which is what a self-hosted site's homepage is.
   */
  readonly identityPages?: readonly string[];
  readonly fetch: typeof globalThis.fetch;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
  /** Overridable for tests; the real run uses a worker thread. */
  readonly parser?: FeedDocumentParser;
}

export interface DiscoveryResult {
  readonly ranAt: Date;
  /** Identity, feed and own-site pages fetched, excluding failed requests. */
  readonly documentsFetched: number;
  /** Feed-link targets that were fetched (the identity page is not counted). */
  readonly feedsProcessed: number;
  readonly entriesExamined: number;
  /** Own-site page fallback / reconciliation fetches. */
  readonly ownSitePagesFetched: number;
  /** Discovered mapping pairs seen in this run's readings. */
  readonly mappingsSeen: number;
}

/** Options for one discovery pass. A bare `run()` is an ordinary pass. */
export interface DiscoveryRunOptions {
  /**
   * Set aside the persisted no-syndication negative result so every own-site
   * fallback page is fetched and parsed again. Feed discovery, paging,
   * mapping updates and retractions, and run-time recording stay the same.
   */
  readonly force?: boolean;
}

const ACCEPT_HEADER =
  'text/html, application/xhtml+xml, application/atom+xml, application/rss+xml, ' +
  'application/xml;q=0.9, */*;q=0.1';

/** A ceiling on a single rel=next chain, so a hostile cycle without URLs cannot run forever. */
const MAX_PAGES_PER_DOCUMENT = 1_000;

type FetchedDocument =
  | {
      readonly kind: 'ok';
      readonly url: string;
      readonly body: string;
      readonly contentType?: string;
      readonly linkHeader?: string;
    }
  | { readonly kind: 'gone'; readonly url: string }
  | { readonly kind: 'failed'; readonly url: string };

interface PendingUpdate extends DiscoveredSyndicationUpdate {
  readonly siloCopyUrls: readonly string[];
}

export class DiscoveryCrawler {
  readonly #pipeline: Pipeline;
  readonly #repository: Repository;
  readonly #ownSiteDomains: OwnSiteDomains;
  readonly #identityPages: readonly string[];
  readonly #fetch: typeof globalThis.fetch;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #signal: AbortSignal;
  readonly #parser: FeedDocumentParser | undefined;

  constructor(options: DiscoveryCrawlerOptions) {
    this.#pipeline = options.pipeline;
    this.#repository = options.repository;
    this.#ownSiteDomains = ownSiteDomainsFrom(options.ownSites);
    this.#identityPages =
      options.identityPages ??
      [...this.#ownSiteDomains].map((domain) => `https://${domain}/`);
    this.#fetch = options.fetch;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#signal = options.signal ?? new AbortController().signal;
    this.#parser = options.parser;
  }

  async run(options: DiscoveryRunOptions = {}): Promise<DiscoveryResult> {
    const force = options.force === true;
    const parser = this.#parser ?? new WorkerFeedParser();
    const onAbort = (): void => {
      void parser.close();
    };
    this.#signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.#run(parser, force);
    } finally {
      this.#signal.removeEventListener('abort', onAbort);
      await parser.close();
    }
  }

  async #run(parser: FeedDocumentParser, force: boolean): Promise<DiscoveryResult> {
    this.#throwIfAborted();
    const examinedAt = this.#clock.now();
    const priorMappingUrls = new Set(
      (await this.#repository.listSyndicationMappings({ activeOnly: true }))
        .filter(
          (mapping) =>
            mapping.discovered && isOwnSiteUrl(mapping.ownSiteUrl, this.#ownSiteDomains),
        )
        .map((mapping) => mapping.ownSiteUrl),
    );

    const visitedDocuments = new Set<string>();
    const seenMappingUrls = new Set<string>();
    const successfulOwnSiteDomains = new Set<string>();
    const feedQueue: string[] = [];
    const pendingUpdates = new Map<string, PendingUpdate>();
    const pendingPages = new Map<string, CrawledPageRecord>();

    let documentsFetched = 0;
    let feedsProcessed = 0;
    let entriesExamined = 0;
    let ownSitePagesFetched = 0;
    let mappingsSeen = 0;

    const enqueueFeed = (url: string): void => {
      if (!visitedDocuments.has(url) && !feedQueue.includes(url)) feedQueue.push(url);
    };

    const setUpdate = (ownSiteUrl: string, siloCopyUrls: readonly string[]): void => {
      pendingUpdates.set(ownSiteUrl, {
        ownSiteUrl,
        siloCopyUrls: [...new Set(siloCopyUrls)],
      });
    };

    const markPage = (page: CrawledPageRecord): void => {
      pendingPages.set(page.ownSiteUrl, page);
    };

    /**
     * Commit one page's readings. The discovered claims go in before the page
     * reading is recorded: an interruption before the negative marker is
     * written repeats the examination next run, while recording the negative
     * first could suppress the retraction it belongs to.
     */
    const flush = async (): Promise<void> => {
      const updates = [...pendingUpdates.values()];
      const crawled = [...pendingPages.values()];
      if (updates.length === 0 && crawled.length === 0) return;
      if (updates.length > 0) {
        await this.#pipeline.syncDiscoveredSyndicationMappingsBatch(updates);
        mappingsSeen += updates.reduce((count, update) => count + update.siloCopyUrls.length, 0);
      }
      if (crawled.length > 0) {
        await this.#repository.recordCrawledPages(crawled);
      }
      pendingUpdates.clear();
      pendingPages.clear();
    };

    const fetchDocument = async (url: string): Promise<FetchedDocument> => {
      this.#throwIfAborted();
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: 'GET',
          headers: { accept: ACCEPT_HEADER },
          signal: this.#signal,
        });
      } catch (error) {
        this.#throwIfAborted();
        this.#logger.warn('fetching a discovery document failed', {
          url,
          error: error instanceof Error ? error.message : String(error),
        });
        return { kind: 'failed', url };
      }

      if (response.status === 404 || response.status === 410) {
        await discardBody(response);
        return { kind: 'gone', url };
      }
      if (!response.ok) {
        await discardBody(response);
        this.#logger.warn('a discovery document answered with an error', {
          url,
          status: response.status,
        });
        return { kind: 'failed', url };
      }

      let body: string;
      try {
        body = await response.text();
      } catch (error) {
        this.#throwIfAborted();
        this.#logger.warn('reading a discovery document failed', {
          url,
          error: error instanceof Error ? error.message : String(error),
        });
        return { kind: 'failed', url };
      }
      const contentType = response.headers.get('content-type') ?? undefined;
      const linkHeader = response.headers.get('link') ?? undefined;
      return {
        kind: 'ok',
        url,
        body,
        ...(contentType === undefined ? {} : { contentType }),
        ...(linkHeader === undefined ? {} : { linkHeader }),
      };
    };

    const parseDocument = async (
      document: Extract<FetchedDocument, { kind: 'ok' }>,
      ownSiteUrl?: string,
    ): Promise<ParsedFeedDocument | undefined> => {
      this.#throwIfAborted();
      try {
        return await parser.parse({
          url: document.url,
          body: document.body,
          ...(document.contentType === undefined ? {} : { contentType: document.contentType }),
          ...(document.linkHeader === undefined ? {} : { linkHeader: document.linkHeader }),
          ...(ownSiteUrl === undefined ? {} : { ownSiteUrl }),
        });
      } catch (error) {
        this.#throwIfAborted();
        this.#logger.warn('parsing a discovery document failed', {
          url: document.url,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    };

    const examineOwnSitePost = async (
      ownSiteUrl: string,
      feedVersion?: string,
    ): Promise<void> => {
      const fetched = await fetchDocument(ownSiteUrl);
      if (fetched.kind === 'failed') return;
      ownSitePagesFetched += 1;

      let siloCopyUrls: string[] = [];
      if (fetched.kind === 'ok') {
        const parsed = await parseDocument(fetched, ownSiteUrl);
        if (parsed === undefined) return;
        siloCopyUrls = cleanSyndicationUrls(parsed.syndicationUrls);
      }
      setUpdate(ownSiteUrl, siloCopyUrls);
      markPage({
        ownSiteUrl,
        hasSyndication: siloCopyUrls.length > 0,
        ...(feedVersion === undefined ? {} : { feedVersion }),
        lastExaminedAt: examinedAt,
      });
    };

    const processEntries = async (entries: ParsedFeedDocument['entries']): Promise<void> => {
      for (const entry of entries) {
        this.#throwIfAborted();
        const ownSiteUrl = entry.ownSiteUrl;
        if (!isOwnSiteUrl(ownSiteUrl, this.#ownSiteDomains)) continue;
        if (priorMappingUrls.has(ownSiteUrl)) seenMappingUrls.add(ownSiteUrl);
        entriesExamined += 1;
        const feedVersion = entryFeedVersion(entry);

        const syndicationUrls = cleanSyndicationUrls(entry.syndicationUrls);
        if (syndicationUrls.length > 0) {
          // The feed copy carried the link: no own-site page request is needed.
          setUpdate(ownSiteUrl, syndicationUrls);
          markPage({
            ownSiteUrl,
            hasSyndication: true,
            ...(feedVersion === undefined ? {} : { feedVersion }),
            lastExaminedAt: examinedAt,
          });
          continue;
        }

        const prior = await this.#repository.getCrawledPage(ownSiteUrl);
        if (
          !force &&
          prior !== undefined &&
          !prior.hasSyndication &&
          (feedVersion === undefined || prior.feedVersion === feedVersion)
        ) {
          // A previous run examined this page and found no syndication link.
          continue;
        }
        await examineOwnSitePost(ownSiteUrl, feedVersion);
      }
    };

    const processDocumentChain = async (
      startUrl: string,
      discoverFeeds: boolean,
      ownerDomain?: string,
    ): Promise<void> => {
      let next: string | undefined = startUrl;
      let pagesInChain = 0;
      while (next !== undefined) {
        this.#throwIfAborted();
        if (visitedDocuments.has(next)) break;
        if (pagesInChain >= MAX_PAGES_PER_DOCUMENT) {
          this.#logger.warn('a discovery document chain exceeded its page ceiling', {
            url: startUrl,
            pages: pagesInChain,
          });
          break;
        }
        visitedDocuments.add(next);
        pagesInChain += 1;

        const fetched = await fetchDocument(next);
        if (fetched.kind !== 'ok') break;
        documentsFetched += 1;
        const parsed = await parseDocument(fetched);
        if (parsed === undefined) break;
        if (discoverFeeds) {
          if (ownerDomain !== undefined && this.#ownSiteDomains.has(ownerDomain)) {
            successfulOwnSiteDomains.add(ownerDomain);
          }
          for (const feedUrl of parsed.feedUrls) enqueueFeed(feedUrl);
        } else {
          feedsProcessed += 1;
        }

        await processEntries(parsed.entries);
        await flush();
        next = parsed.nextPageUrl;
      }
    };

    try {
      for (const identityPage of this.#identityPages) {
        this.#throwIfAborted();
        const ownerDomain = domainOf(identityPage) ?? undefined;
        await processDocumentChain(identityPage, true, ownerDomain);
      }

      while (feedQueue.length > 0) {
        this.#throwIfAborted();
        const feedUrl = feedQueue.shift();
        if (feedUrl === undefined) break;
        await processDocumentChain(feedUrl, false);
      }

      // If a post disappeared from the feed, its old mapping must not stay in
      // use forever. Only reconcile when its own site's identity page was read
      // successfully this run, and confirm against the own-site page rather than
      // treating absence from one feed as removal.
      const reconciled = new Set<string>();
      for (const ownSiteUrl of priorMappingUrls) {
        if (seenMappingUrls.has(ownSiteUrl) || reconciled.has(ownSiteUrl)) continue;
        if (!isOwnSiteUrl(ownSiteUrl, this.#ownSiteDomains)) continue;
        const domain = domainOf(ownSiteUrl);
        if (domain === null || !successfulOwnSiteDomains.has(domain)) continue;
        reconciled.add(ownSiteUrl);

        const prior = await this.#repository.getCrawledPage(ownSiteUrl);
        if (!force && prior !== undefined && !prior.hasSyndication) {
          setUpdate(ownSiteUrl, []);
          continue;
        }
        await examineOwnSitePost(ownSiteUrl, prior?.feedVersion);
      }
      await flush();
    } finally {
      pendingUpdates.clear();
      pendingPages.clear();
    }

    const ranAt = this.#clock.now();
    await this.#repository.recordDiscoveryRun(ranAt);
    return {
      ranAt,
      documentsFetched,
      feedsProcessed,
      entriesExamined,
      ownSitePagesFetched,
      mappingsSeen,
    };
  }

  #throwIfAborted(): void {
    if (!this.#signal.aborted) return;
    const error = new Error('the discovery run was aborted');
    error.name = 'AbortError';
    throw error;
  }
}

function entryFeedVersion(
  entry: ParsedFeedDocument['entries'][number],
): string | undefined {
  if (entry.updatedAt === undefined && entry.publishedAt === undefined) return undefined;
  return JSON.stringify([entry.updatedAt ?? null, entry.publishedAt ?? null]);
}

function cleanSyndicationUrls(values: readonly string[]): string[] {
  const cleaned: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.hostname === ''
    ) {
      continue;
    }
    // Keep the URL as the page published it: target computation compares a
    // mapping's silo URL byte for byte when the extension has no canonicalizer.
    if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
  }
  return cleaned;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The status already decided this response; a failed cancel changes nothing.
  }
}
