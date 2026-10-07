import type { Classification } from '../core/interaction-types.ts';
import type { LinkRef, LinkRole, SiloIdentity } from '../extension/interface.ts';
import { Pipeline } from '../core/pipeline.ts';
import type { OpaqueIdFactory } from '../core/opaque-id.ts';
import type { DeliveryTransport } from '../delivery/transport.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { InMemoryRepository } from '../repository/memory.ts';
import type {
  Repository,
  SiloAccountRecord,
  SourcePageRecord,
  UserRecord,
} from '../repository/interface.ts';
import type { FakeExtension, FakeItem } from './fake-extension.ts';
import { fakeExtension } from './fake-extension.ts';
import type { RecordingLog } from './recording-log.ts';
import { CollectingLogger, FakeClock, ScriptedTransport, stubFetch } from './test-doubles.ts';

/**
 * The whole pipeline, in process, with no network: a user with verified own
 * sites, a connected silo account, a fixture extension, and a scripted
 * transport. Ticket 12's local demonstration runs on the same pieces.
 */

export const BASE_URL = 'https://luigi.example';
export const DEFAULT_OWN_DOMAINS = ['own.example'];

export interface WalkthroughOptions {
  readonly items?: readonly FakeItem[];
  readonly ownDomains?: readonly string[];
  readonly identity?: SiloIdentity;
  readonly nextCursor?: string;
  readonly extensionId?: string;
  /** For a fixture that must be handed something unusual, e.g. a slash-bearing id. */
  readonly extension?: FakeExtension;
  /** Defaults to a scripted transport that answers every delivery with a 200. */
  readonly transport?: DeliveryTransport;
  readonly now?: Date;
  readonly mintOpaqueId?: OpaqueIdFactory;
  /** Injected HTTP client. Defaults to a stub that performs no network I/O. */
  readonly fetch?: typeof globalThis.fetch;
  readonly credential?: string;
}

export interface Walkthrough {
  /**
   * The storage the walkthrough built. Typed as the interface, because the core
   * does not know which implementation it has (ADR-0004); the durability tests
   * in `src/core/durability.test.ts` put the shipped one behind the same type.
   */
  readonly repo: Repository;
  readonly registry: ExtensionRegistry;
  readonly extension: FakeExtension;
  readonly log: RecordingLog;
  readonly user: UserRecord;
  readonly account: SiloAccountRecord;
  readonly clock: FakeClock;
  readonly transport: DeliveryTransport;
  readonly logger: CollectingLogger;
  readonly pipeline: Pipeline;
  readonly baseUrl: string;
}

/** Every source page this account's interactions have, in interaction order. */
export async function sourcePages(w: Walkthrough): Promise<SourcePageRecord[]> {
  const interactions = await w.repo.listInteractions(w.account.id);
  const found = await Promise.all(
    interactions.map((interaction) => w.repo.findSourcePageByInteraction(interaction.id)),
  );

  return found.filter((page): page is SourcePageRecord => page !== undefined);
}

/** A counting id factory, so a failing test names records instead of uuids. */
export function countingIds(prefix: string): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}-${next}`;
  };
}

/**
 * One link out of an interaction.
 *
 * The default role is the one an interaction's own subject link carries, whatever
 * the type: `reply-to` means "the URL this interaction is about", a liked or
 * bookmarked post included. A silo that attributes a second own-site URL to
 * someone else reports it as `mentioned`, which makes it a secondary target.
 */
export function link(url: string, role: LinkRole = 'reply-to'): LinkRef {
  return { url, role };
}

export interface ItemSpec {
  readonly id?: string;
  readonly classified?: Classification | string;
  readonly author?: string;
  readonly body?: string;
  readonly siloUrl?: string;
  readonly publishedAt?: Date | string;
  readonly links?: readonly LinkRef[];
  readonly isPublic?: boolean;
}

/** One silo item, as the fixture extension would hand it back. */
export function item(spec: ItemSpec = {}): FakeItem {
  return {
    id: spec.id ?? 'fake-item-1',
    // `null` is a real classification meaning "nothing to record", so it must
    // not be confused with an absent one.
    classification: spec.classified === undefined ? 'like-of' : spec.classified,
    normalized: {
      authorIdentity: spec.author ?? '@bob@fake.example',
      body: spec.body ?? 'What a lovely post.',
      siloUrl: spec.siloUrl ?? 'https://fake.example/@bob/1',
      publishedAt: new Date(spec.publishedAt ?? '2026-01-01T00:00:00.000Z'),
      links: spec.links ?? [],
      isPublic: spec.isPublic ?? true,
    },
  };
}

export async function walkthrough(options: WalkthroughOptions = {}): Promise<Walkthrough> {
  const clock = new FakeClock(options.now ?? '2026-01-01T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  const logger = new CollectingLogger();
  const transport = options.transport ?? new ScriptedTransport();
  const baseUrl = BASE_URL;

  const extension =
    options.extension ??
    fakeExtension({
      id: options.extensionId ?? 'fake',
      items: options.items ?? [],
      identity: options.identity,
      nextCursor: options.nextCursor,
    });
  registry.register(extension);

  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    baseUrl,
    clock,
    logger,
    mintOpaqueId: options.mintOpaqueId ?? countingIds('opaque'),
    fetch: options.fetch ?? stubFetch(),
  });

  const user = await repo.createUser({ meUrl: 'https://own.example/' });
  for (const domain of options.ownDomains ?? DEFAULT_OWN_DOMAINS) {
    await repo.addOwnSite(user.id, domain, clock.now());
  }

  const account = await pipeline.connectAccount({
    userId: user.id,
    extensionId: extension.id,
    credential: options.credential ?? 'a-credential',
  });

  return {
    repo,
    registry,
    extension,
    log: extension.log,
    user,
    account,
    clock,
    transport,
    logger,
    pipeline,
    baseUrl,
  };
}
