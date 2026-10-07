import { randomUUID } from 'node:crypto';

import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import { NoSuchRecordError, UniqueViolationError } from './errors.ts';
import type {
  NewInteraction,
  NewSiloAccount,
  NewSourcePage,
  NewTarget,
  NewUser,
  OwnSiteRecord,
  InteractionRecord,
  Repository,
  SiloAccountRecord,
  SourcePageRecord,
  TargetRecord,
  UserRecord,
} from './interface.ts';

export interface InMemoryRepositoryOptions {
  readonly newId?: () => string;
  readonly clock?: Clock;
}

const SEP = '\u0000';

function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * The repository the pipeline's tests run against, with no database present.
 *
 * It enforces the same uniqueness constraints the SQLite schema does, so a test
 * that passes here is not passing because the fake was more forgiving.
 */
export class InMemoryRepository implements Repository {
  readonly #newId: () => string;
  readonly #clock: Clock;

  readonly #users = new Map<string, UserRecord>();
  readonly #ownSites = new Map<string, OwnSiteRecord>();
  readonly #accounts = new Map<string, SiloAccountRecord>();
  readonly #interactions = new Map<string, InteractionRecord>();
  readonly #interactionBySiloItem = new Map<string, string>();
  readonly #sourcePages = new Map<string, SourcePageRecord>();
  readonly #sourcePageByInteraction = new Map<string, string>();
  readonly #sourcePageByOpaqueId = new Map<string, string>();
  readonly #targets = new Map<string, TargetRecord>();
  readonly #targetByUrl = new Map<string, string>();

  constructor(options: InMemoryRepositoryOptions = {}) {
    this.#newId = options.newId ?? (() => randomUUID());
    this.#clock = options.clock ?? systemClock;
  }

  // -- users and own sites ---------------------------------------------------

  async createUser(user: NewUser): Promise<UserRecord> {
    const record: UserRecord = { ...copy(user), id: this.#newId(), createdAt: this.#clock.now() };
    this.#users.set(record.id, record);
    return copy(record);
  }

  async getUser(id: string): Promise<UserRecord | undefined> {
    return this.#maybe(this.#users.get(id));
  }

  async addOwnSite(userId: string, domain: string, verifiedAt: Date): Promise<OwnSiteRecord> {
    this.#requireUser(userId);
    const key = userId + SEP + domain;
    if (this.#ownSites.has(key)) {
      throw new UniqueViolationError('own site', `${domain} for ${userId}`);
    }
    const record: OwnSiteRecord = { userId, domain, verifiedAt: copy(verifiedAt) };
    this.#ownSites.set(key, record);
    return copy(record);
  }

  async listOwnSites(userId: string): Promise<OwnSiteRecord[]> {
    return [...this.#ownSites.values()]
      .filter((site) => site.userId === userId)
      .map((site) => copy(site));
  }

  async removeOwnSite(userId: string, domain: string): Promise<void> {
    this.#ownSites.delete(userId + SEP + domain);
  }

  // -- silo accounts ---------------------------------------------------------

  async createSiloAccount(account: NewSiloAccount): Promise<SiloAccountRecord> {
    this.#requireUser(account.userId);
    for (const existing of this.#accounts.values()) {
      if (
        existing.userId === account.userId &&
        existing.extensionId === account.extensionId &&
        existing.identity.accountId === account.identity.accountId
      ) {
        throw new UniqueViolationError(
          'silo account',
          `${account.extensionId} ${account.identity.accountId}`,
        );
      }
    }
    const record: SiloAccountRecord = { ...copy(account), id: this.#newId(), createdAt: this.#clock.now() };
    this.#accounts.set(record.id, record);
    return copy(record);
  }

  async getSiloAccount(id: string): Promise<SiloAccountRecord | undefined> {
    return this.#maybe(this.#accounts.get(id));
  }

  async listSiloAccounts(userId?: string): Promise<SiloAccountRecord[]> {
    return [...this.#accounts.values()]
      .filter((account) => userId === undefined || account.userId === userId)
      .map((account) => copy(account));
  }

  async updateSiloAccount(account: SiloAccountRecord): Promise<void> {
    this.#require(this.#accounts, account.id, 'silo account');
    this.#accounts.set(account.id, copy(account));
  }

  // -- interactions ----------------------------------------------------------

  async createInteraction(interaction: NewInteraction): Promise<InteractionRecord> {
    const key = interaction.siloAccountId + SEP + interaction.siloItemId;
    if (this.#interactionBySiloItem.has(key)) {
      throw new UniqueViolationError(
        'interaction for silo item',
        `${interaction.siloAccountId} ${interaction.siloItemId}`,
      );
    }
    const now = this.#clock.now();
    const record: InteractionRecord = {
      ...copy(interaction),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#interactions.set(record.id, record);
    this.#interactionBySiloItem.set(key, record.id);
    return copy(record);
  }

  async getInteraction(id: string): Promise<InteractionRecord | undefined> {
    return this.#maybe(this.#interactions.get(id));
  }

  async findInteractionBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<InteractionRecord | undefined> {
    const id = this.#interactionBySiloItem.get(siloAccountId + SEP + siloItemId);
    return id === undefined ? undefined : this.#maybe(this.#interactions.get(id));
  }

  async listInteractions(siloAccountId: string): Promise<InteractionRecord[]> {
    return [...this.#interactions.values()]
      .filter((interaction) => interaction.siloAccountId === siloAccountId)
      .map((interaction) => copy(interaction));
  }

  async updateInteraction(interaction: InteractionRecord): Promise<void> {
    this.#require(this.#interactions, interaction.id, 'interaction');
    const record: InteractionRecord = { ...copy(interaction), updatedAt: this.#clock.now() };
    this.#interactions.set(record.id, record);
  }

  // -- source pages ----------------------------------------------------------

  async createSourcePage(page: NewSourcePage): Promise<SourcePageRecord> {
    if (this.#sourcePageByInteraction.has(page.interactionId)) {
      throw new UniqueViolationError('source page for interaction', page.interactionId);
    }
    if (this.#sourcePageByOpaqueId.has(page.opaqueId)) {
      throw new UniqueViolationError('source page at', page.opaqueId);
    }
    const now = this.#clock.now();
    const record: SourcePageRecord = {
      ...copy(page),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#sourcePages.set(record.id, record);
    this.#sourcePageByInteraction.set(record.interactionId, record.id);
    this.#sourcePageByOpaqueId.set(record.opaqueId, record.id);
    return copy(record);
  }

  async getSourcePage(id: string): Promise<SourcePageRecord | undefined> {
    return this.#maybe(this.#sourcePages.get(id));
  }

  async findSourcePageByInteraction(interactionId: string): Promise<SourcePageRecord | undefined> {
    const id = this.#sourcePageByInteraction.get(interactionId);
    return id === undefined ? undefined : this.#maybe(this.#sourcePages.get(id));
  }

  async findSourcePageByOpaqueId(opaqueId: string): Promise<SourcePageRecord | undefined> {
    const id = this.#sourcePageByOpaqueId.get(opaqueId);
    return id === undefined ? undefined : this.#maybe(this.#sourcePages.get(id));
  }

  async updateSourcePage(page: SourcePageRecord): Promise<void> {
    this.#require(this.#sourcePages, page.id, 'source page');
    this.#sourcePages.set(page.id, { ...copy(page), updatedAt: this.#clock.now() });
  }

  // -- targets ---------------------------------------------------------------

  async createTarget(target: NewTarget): Promise<TargetRecord> {
    const key = target.sourcePageId + SEP + target.targetUrl;
    if (this.#targetByUrl.has(key)) {
      throw new UniqueViolationError('target', target.targetUrl);
    }
    const now = this.#clock.now();
    const record: TargetRecord = {
      ...copy(target),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#targets.set(record.id, record);
    this.#targetByUrl.set(key, record.id);
    return copy(record);
  }

  async getTarget(id: string): Promise<TargetRecord | undefined> {
    return this.#maybe(this.#targets.get(id));
  }

  async findTarget(sourcePageId: string, targetUrl: string): Promise<TargetRecord | undefined> {
    const id = this.#targetByUrl.get(sourcePageId + SEP + targetUrl);
    return id === undefined ? undefined : this.#maybe(this.#targets.get(id));
  }

  async listTargets(sourcePageId: string): Promise<TargetRecord[]> {
    return [...this.#targets.values()]
      .filter((target) => target.sourcePageId === sourcePageId)
      .map((target) => copy(target));
  }

  async updateTarget(target: TargetRecord): Promise<void> {
    this.#require(this.#targets, target.id, 'target');
    this.#targets.set(target.id, { ...copy(target), updatedAt: this.#clock.now() });
  }

  async listTargetsAwaitingDelivery(now: Date): Promise<TargetRecord[]> {
    const at = now.getTime();
    return [...this.#targets.values()]
      .filter(
        (target) =>
          target.state === 'unsent' ||
          (target.state === 'error' &&
            (target.nextAttemptAt === undefined || target.nextAttemptAt.getTime() <= at)),
      )
      .map((target) => copy(target));
  }

  // -- internals -------------------------------------------------------------

  #maybe<T>(record: T | undefined): T | undefined {
    return record === undefined ? undefined : copy(record);
  }

  #require<T>(store: Map<string, T>, id: string, what: string): void {
    if (!store.has(id)) {
      throw new NoSuchRecordError(what, id);
    }
  }

  #requireUser(userId: string): void {
    this.#require(this.#users, userId, 'user');
  }
}

