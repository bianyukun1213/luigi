import type { Classification } from '../../../src/core/interaction-types.ts';
import type { AvatarUploader } from '../../../src/core/avatar-storage.ts';
import { ADMIN_TOKEN_ENV } from '../../../src/config/configuration.ts';
import {
  CredentialCipher,
  ENCRYPTION_KEY_ENV,
  encryptionKeyFromEnv,
} from '../../../src/core/credential-cipher.ts';
import type { AuthorProfile, LinkRef, LinkRole, SiloIdentity } from '../../../src/extension/interface.ts';
import { Pipeline } from '../../../src/core/pipeline.ts';
import type { OpaqueIdFactory } from '../../../src/core/opaque-id.ts';
import type { DeliveryTransport } from '../../../src/delivery/transport.ts';
import { ExtensionRegistry } from '../../../src/extension/registry.ts';
import { InMemoryRepository } from '../doubles/in-memory-repository.ts';
import type {
  Repository,
  SiloAccountRecord,
  SourcePageRecord,
} from '../../../src/repository/interface.ts';
import type { FakeExtension, FakeItem } from '../doubles/fake-extension.ts';
import { fakeExtension } from '../doubles/fake-extension.ts';
import type { RecordingLog } from '../doubles/recording-log.ts';
import { CollectingLogger, FakeClock, ScriptedTransport, stubFetch } from '../doubles/test-doubles.ts';
import { renderSourcePageHtml } from '../../../src/http/source-page-renderer.ts';

/**
 * The whole pipeline, in process, with no network: a supplied own-site set, a
 * connected silo account, a fixture extension, and a scripted transport. The
 * local demonstration runs on the same pieces.
 */

export const BASE_URL = 'https://luigi.example';
export const DEFAULT_OWN_DOMAINS = ['own.example'];
/** A valid 32-byte key, fixed for tests so ciphertext is still random but the key is known. */
export const TEST_ENCRYPTION_KEY =
  '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
/** The management token most tests put in the environment. */
export const TEST_ADMIN_TOKEN = 'management-secret';

/** Environment with only the management token, for configuration fixtures. */
export function adminEnvironment(
  adminToken: string = TEST_ADMIN_TOKEN,
): Record<string, string> {
  return { [ADMIN_TOKEN_ENV]: adminToken };
}

/** Environment with the management token and the test encryption key, for service fixtures. */
export function serviceEnvironment(
  adminToken: string = TEST_ADMIN_TOKEN,
): Record<string, string> {
  return { ...adminEnvironment(adminToken), [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY };
}

/** The one cipher a test pipeline uses unless it is testing a key change. */
export function testCredentialCipher(keyHex: string = TEST_ENCRYPTION_KEY): CredentialCipher {
  return new CredentialCipher(encryptionKeyFromEnv({ [ENCRYPTION_KEY_ENV]: keyHex }));
}

export interface WalkthroughOptions {
  readonly items?: readonly FakeItem[];
  readonly ownSites?: readonly string[];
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
  /** Defaults to a cipher under {@link TEST_ENCRYPTION_KEY}. */
  readonly credentialCipher?: CredentialCipher;
  readonly avatarStorage?: AvatarUploader;
  readonly onAvatarWork?: () => void;
  /** Jitter source for author refresh due times. Defaults to Math.random. */
  readonly random?: () => number;
  /** The most due authors one automatic author refresh pass starts. */
  readonly authorRefreshBatchSize?: number;
  /** The most automatic author refreshes one pass keeps in flight together. */
  readonly authorRefreshConcurrency?: number;
  /** Supply the storage (for example SQLite) instead of the default in-memory repository. */
  readonly repo?: Repository;
  /** Supply the clock the supplied repository also uses. */
  readonly clock?: FakeClock;
  /** The service shutdown signal; aborting it cancels background refreshes. */
  readonly signal?: AbortSignal;
}

export interface Walkthrough {
  /**
   * The storage the walkthrough built. Typed as the interface, because the core
   * does not know which implementation it has (ADR-0004); the durability tests
   * in `tests/core/durability.test.ts` put the shipped one behind the same type.
   */
  readonly repo: Repository;
  readonly registry: ExtensionRegistry;
  readonly extension: FakeExtension;
  readonly log: RecordingLog;
  readonly account: SiloAccountRecord;
  readonly clock: FakeClock;
  readonly transport: DeliveryTransport;
  readonly logger: CollectingLogger;
  readonly pipeline: Pipeline;
  readonly credentialCipher: CredentialCipher;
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
  /** Extension-supplied stable author native id; absent keeps per-interaction behaviour. */
  readonly nativeId?: string;
  readonly body?: string;
  readonly siloPermalink?: string;
  readonly publishedAt?: Date | string;
  readonly links?: readonly LinkRef[];
  readonly isPublic?: boolean;
  readonly profile?: AuthorProfile;
  /** Extension-supplied native channel key; absent means account-scoped. */
  readonly channelKey?: string;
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
      ...(spec.nativeId === undefined ? {} : { authorNativeId: spec.nativeId }),
      body: spec.body ?? 'What a lovely post.',
      siloPermalink: spec.siloPermalink ?? 'https://fake.example/@bob/1',
      publishedAt: new Date(spec.publishedAt ?? '2026-01-01T00:00:00.000Z'),
      links: spec.links ?? [],
      isPublic: spec.isPublic ?? true,
      ...(spec.channelKey === undefined ? {} : { channelKey: spec.channelKey }),
      ...(spec.profile === undefined ? {} : { authorProfile: spec.profile }),
    },
  };
}

export async function walkthrough(options: WalkthroughOptions = {}): Promise<Walkthrough> {
  const clock = options.clock ?? new FakeClock(options.now ?? '2026-01-01T00:00:00.000Z');
  const repo = options.repo ?? new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  const logger = new CollectingLogger();
  const transport = options.transport ?? new ScriptedTransport();
  const baseUrl = BASE_URL;
  const credentialCipher = options.credentialCipher ?? testCredentialCipher();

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
    ownSites: options.ownSites ?? DEFAULT_OWN_DOMAINS,
    clock,
    logger,
    mintOpaqueId: options.mintOpaqueId ?? countingIds('opaque'),
    fetch: options.fetch ?? stubFetch(),
    credentialCipher,
    sourcePageRenderer: renderSourcePageHtml,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.avatarStorage === undefined ? {} : { avatarStorage: options.avatarStorage }),
    ...(options.onAvatarWork === undefined ? {} : { onAvatarWork: options.onAvatarWork }),
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.authorRefreshBatchSize === undefined
      ? {}
      : { authorRefreshBatchSize: options.authorRefreshBatchSize }),
    ...(options.authorRefreshConcurrency === undefined
      ? {}
      : { authorRefreshConcurrency: options.authorRefreshConcurrency }),
  });

  const account = await pipeline.connectAccount({
    extensionId: extension.id,
    credential: options.credential ?? 'a-credential',
  });

  return {
    repo,
    registry,
    extension,
    log: extension.log,
    account,
    clock,
    transport,
    logger,
    pipeline,
    credentialCipher,
    baseUrl,
  };
}
